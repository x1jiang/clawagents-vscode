import { normalizeEfficiency } from "./efficiency";
import * as http from "http";
import * as vscode from "vscode";
import type { SidecarHandle } from "./sidecar";
import type {
  AgentMode,
  AutoApprove,
  ChatSummary,
  ChatGroup,
  ConversationTiming,
  HostToWebview,
  InteractionStyle,
  JobSummary,
  ModelRoute,
} from "./protocol";

export type StreamHandlers = {
  onEvent: (msg: HostToWebview) => void;
  signal?: AbortSignal;
};

function parseSidecarErrorBody(body: string): {
  detailMessage: string;
  conflict: boolean;
} {
  const trimmed = body.trim();
  if (!trimmed) {
    return { detailMessage: "Empty error response", conflict: false };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      const conflict = parsed.conflict === true;
      const detail = parsed.error ?? parsed.detail ?? parsed.message;
      if (typeof detail === "string" && detail.trim()) {
        return { detailMessage: detail.trim(), conflict };
      }
      return { detailMessage: trimmed, conflict };
    }
  } catch {
    // Plain-text error body
  }
  return { detailMessage: trimmed, conflict: false };
}

export class SidecarHttpError extends Error {
  readonly detailMessage: string;
  readonly conflict: boolean;

  constructor(
    readonly method: string,
    readonly pathName: string,
    readonly statusCode: number,
    readonly body: string,
  ) {
    const parsed = parseSidecarErrorBody(body);
    super(`${method} ${pathName} HTTP ${statusCode}: ${parsed.detailMessage}`);
    this.detailMessage = parsed.detailMessage;
    this.conflict = statusCode === 409 && parsed.conflict;
  }
}

/** Only a confirmed missing chat may invalidate its saved selection. */
export function isChatNotFoundError(error: unknown, chatId: string): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error as Partial<SidecarHttpError>;
  const path = detail.pathName?.split("?")[0];
  const target = `/chats/${encodeURIComponent(chatId)}`;
  return detail.statusCode === 404 && (
    (detail.method === "GET" && (path === target || path === target + "/meta")) ||
    (detail.method === "PATCH" && path === target)
  );
}

/** True for local sidecar transport failures that mean "restart me". */
export function isSidecarTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code || "")
      : "";
  return (
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EADDRNOTAVAIL" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    /timed out after \d+ms/i.test(msg) ||
    /\bETIMEDOUT\b/.test(msg) ||
    /\bECONNREFUSED\b/.test(msg) ||
    /\bEADDRNOTAVAIL\b/.test(msg) ||
    /\bECONNRESET\b/.test(msg)
  );
}

export function requestJson<T>(
  handle: Pick<SidecarHandle, "port" | "token">,
  method: string,
  pathName: string,
  body?: unknown,
  timeoutMs = 8_000,
): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: handle.port,
        path: pathName,
        method,
        headers: {
          Authorization: `Bearer ${handle.token}`,
          // Avoid keep-alive pileups when the sidecar hangs mid-response.
          Connection: "close",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : { "Content-Length": 0 }),
        },
        timeout: timeoutMs,
      },
      (res) => {
        // Decode as one UTF-8 stream. Calling toString() per chunk turned any
        // multibyte character split across two chunks into U+FFFD, so
        // restored transcripts with CJK or emoji showed stray "\uFFFD".
        res.setEncoding("utf8");
        let data = "";
        let ended = false;
        res.on("data", (c: string) => {
          data += c;
        });
        res.on("end", () => {
          ended = true;
          if (res.statusCode && res.statusCode >= 400) {
            reject(new SidecarHttpError(method, pathName, res.statusCode, data));
            return;
          }
          if (!data) {
            resolve({} as T);
            return;
          }
          try {
            resolve(JSON.parse(data) as T);
          } catch {
            // A body that is not JSON is a broken response, not an empty
            // success: callers would otherwise read missing fields as defaults.
            reject(
              new Error(
                `${method} ${pathName} returned an invalid JSON body (${data.length} chars)`,
              ),
            );
          }
        });
        // The sidecar can die after sending headers (restart, crash). Then
        // neither "end" nor the request's "error" fires, and the caller would
        // wait forever. Settle on the response's own error/close instead.
        const dropped = (cause?: Error) => {
          if (ended) {
            return;
          }
          ended = true;
          const err = new Error(
            `${method} ${pathName} connection closed before the response completed` +
              (cause?.message ? `: ${cause.message}` : "") +
              " (ECONNRESET)",
          ) as Error & { code?: string };
          err.code = "ECONNRESET";
          reject(err);
        };
        res.on("error", dropped);
        res.on("aborted", () => dropped());
        res.on("close", () => dropped());
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`${method} ${pathName} timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

function parseSseChunk(
  buffer: string,
): { events: Array<{ event: string; data: string }>; rest: string } {
  const events: Array<{ event: string; data: string }> = [];
  const parts = buffer.split("\n\n");
  const rest = parts.pop() ?? "";
  for (const part of parts) {
    if (!part.trim()) {
      continue;
    }
    let event = "message";
    const dataLines: string[] = [];
    for (const line of part.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    events.push({ event, data: dataLines.join("\n") });
  }
  return { events, rest };
}

function extractFilePath(data: Record<string, unknown>): string | undefined {
  const args =
    typeof data.args === "object" && data.args
      ? (data.args as Record<string, unknown>)
      : data;
  const raw =
    args.path ?? args.file_path ?? args.target_path ?? data.file_path ?? data.path;
  return typeof raw === "string" ? raw : undefined;
}

const INTERNAL_TOOL_ARTIFACT_STATUS =
  /^tool output crushed\/stored id=[A-Za-z0-9._-]+$/;

export function mapAgentEvent(
  kind: string,
  data: Record<string, unknown>,
): HostToWebview | null {
  switch (kind) {
    case "conversation_timing":
      return { type: "conversation_timing", timing: data as ConversationTiming };
    case "assistant_delta":
      return { type: "assistant_delta", delta: String(data.delta ?? data.text ?? "") };
    case "assistant_reset":
      return { type: "assistant_reset" };
    case "assistant_message":
      return {
        type: "assistant_message",
        text: String(data.content ?? data.text ?? data.message ?? ""),
      };
    case "tool_started":
    case "tool_call":
      return {
        type: "tool_started",
        id: String(data.call_id ?? data.id ?? data.name ?? Math.random().toString(36).slice(2)),
        name: String(data.name ?? data.tool_name ?? "tool"),
        args: data.args ?? data.input ?? data.rawInput,
        filePath: extractFilePath(data),
      };
    case "tool_completed":
    case "tool_result":
    case "tool_skipped": {
      // Prefer non-empty text: failed tools often have output="" and the
      // real message only in `error` (bash validator / empty command).
      // Engine streams a longer UI body in `output` / `ui_output` while
      // `preview` stays short for console/model logs — never prefer preview.
      const rawOut =
        data.output ?? data.ui_output ?? data.content ?? data.preview;
      const err = data.error ?? data.reason;
      const outText =
        (typeof rawOut === "string" && rawOut.trim() ? rawOut : "") ||
        (typeof err === "string" && err.trim() ? err : "") ||
        "";
      const skipped = kind === "tool_skipped";
      return {
        type: "tool_completed",
        id: String(data.call_id ?? data.id ?? data.name ?? ""),
        name: String(data.name ?? data.tool_name ?? "tool"),
        // Trust the success flag; do not treat a present `error` field as
        // failure when success is explicitly true.
        success: skipped ? false : data.success !== false,
        output: outText.slice(0, 8000),
        filePath: extractFilePath(data),
      };
    }
    case "permission_required":
      return {
        type: "permission_required",
        requestId: String(data.request_id ?? data.requestId ?? ""),
        tool: String(data.tool ?? data.name ?? "tool"),
        filePath: data.file_path ? String(data.file_path) : undefined,
        command: data.command ? String(data.command) : undefined,
        reason: data.reason ? String(data.reason) : undefined,
      };
    case "ask_user_required":
      return {
        type: "ask_user_required",
        requestId: String(data.request_id ?? data.requestId ?? ""),
        question: String(data.question ?? data.prompt ?? ""),
        secret: typeof data.secret === "boolean" ? data.secret : undefined,
        command: data.command ? String(data.command) : undefined,
      };
    case "plan_approval_required":
      return {
        type: "plan_approval_required",
        requestId: String(data.request_id ?? data.requestId ?? ""),
        planText: String(data.plan_text ?? data.planText ?? ""),
      };
    case "efficiency":
      return { type: "efficiency", efficiency: normalizeEfficiency(data.efficiency) };
    case "usage":
      return {
        type: "usage",
        efficiency: normalizeEfficiency(data.efficiency),
        promptTokens: num(data.prompt_tokens ?? data.promptTokens ?? data.input_tokens),
        completionTokens: num(
          data.completion_tokens ?? data.completionTokens ?? data.output_tokens,
        ),
        totalTokens: num(data.total_tokens ?? data.totalTokens ?? data.tokens_used),
        cachedInputTokens: num(
          data.cached_input_tokens ?? data.cachedInputTokens ?? data.cache_read_tokens,
        ),
        cacheCreationTokens: num(
          data.cache_creation_tokens ??
            data.cacheCreationTokens ??
            data.cache_write_tokens ??
            data.cacheWriteTokens,
        ),
        runCostUsd: num(data.run_cost_usd ?? data.runCostUsd),
        sessionCostUsd: num(data.session_cost_usd ?? data.sessionCostUsd),
        // Only the dedicated field — prompt_tokens is run-cumulative.
        lastInputTokens: num(data.last_input_tokens),
        requestCount: num(data.request_count ?? data.requestCount),
        maxInputTokens: num(data.max_input_tokens ?? data.maxInputTokens),
        longContextRequestCount: num(
          data.long_context_request_count ?? data.longContextRequestCount,
        ),
        nextPromptEstTokens: num(
          data.next_prompt_est_tokens ?? data.nextPromptEstTokens,
        ),
        ttftMs: num(data.time_to_first_token_ms ?? data.ttftMs),
        avgTtftMs: num(data.avg_ttft_ms ?? data.avgTtftMs),
        decodeTps: num(data.decode_tokens_per_sec ?? data.decodeTps),
        steadyDecodeTps: num(data.steady_decode_tps ?? data.steadyDecodeTps),
        maxStepMs: num(data.max_step_ms ?? data.maxStepMs),
        cacheHitRatio: num(data.cache_hit_ratio ?? data.cacheHitRatio),
      };
    case "compact_progress":
      return {
        type: "compact_progress",
        phase: String(data.phase ?? ""),
        message: data.message ? String(data.message) : undefined,
      };
    case "context": {
      const message = String(data.message ?? "context");
      // Artifact offloading is an internal bookkeeping detail. The matching
      // tool card still follows normally, and the model can still hydrate the
      // stored output with retrieve_tool_result when it needs the full text.
      if (INTERNAL_TOOL_ARTIFACT_STATUS.test(message)) {
        return null;
      }
      return {
        type: "status",
        message,
      };
    }
    case "checkpoint":
      return {
        type: "checkpoint",
        sha: String(data.sha ?? ""),
        tool: data.tool ? String(data.tool) : undefined,
        phase: data.phase ? String(data.phase) : undefined,
        label: data.label ? String(data.label) : undefined,
        messageCount: num(data.message_count ?? data.messageCount),
        ts: num(data.ts) ?? Math.floor(Date.now() / 1000),
      };
    case "approval_required":
      return {
        type: "permission_required",
        requestId: String(data.call_id ?? data.id ?? data.request_id ?? ""),
        tool: String(data.tool_name ?? data.name ?? data.tool ?? "tool"),
        reason: "Library require_approval",
      };
    case "retry": {
      const reason = String(data.reason ?? data.message ?? "transient error");
      const attempt = num(data.attempt);
      return {
        type: "status",
        message: `⚠ Retrying${attempt ? ` (attempt ${attempt})` : ""}: ${reason}`,
      };
    }
    case "status": {
      const message = String(data.text ?? data.message ?? "").trim();
      return message ? { type: "status", message } : null;
    }
    case "warn":
      return { type: "status", message: `⚠ ${String(data.message ?? "warning")}` };
    case "error":
      return { type: "error", message: String(data.message ?? data.error ?? "Unknown error") };
    default:
      return null;
  }
}

function num(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

export class GatewayClient {
  constructor(private readonly getHandle: () => SidecarHandle | undefined) {}

  private requireHandle(): SidecarHandle {
    const h = this.getHandle();
    if (!h) {
      throw new Error("Sidecar is not running");
    }
    return h;
  }

  fetchHealth() {
    return requestJson<{ model?: string; workspace?: string; provider?: string }>(
      this.requireHandle(),
      "GET",
      "/health",
    ).catch(() => undefined);
  }

  listChats(q?: string) {
    const path = q ? `/chats?q=${encodeURIComponent(q)}` : "/chats";
    return requestJson<Array<Record<string, unknown>>>(this.requireHandle(), "GET", path);
  }

  createChat(mode: AgentMode = "auto", modelRoute?: ModelRoute) {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/chats", {
      mode,
      model_route: modelRoute,
    });
  }

  getChatMeta(chatId: string) {
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "GET",
      `/chats/${encodeURIComponent(chatId)}/meta`,
    );
  }

  getChat(
    chatId: string,
    opts?: { tail?: number; before?: number; around?: number; all?: boolean },
  ) {
    const qs = new URLSearchParams();
    if (opts?.all) {
      qs.set("all", "1");
    } else {
      if (opts?.tail != null) qs.set("tail", String(opts.tail));
      if (opts?.before != null) qs.set("before", String(opts.before));
      if (opts?.around != null) qs.set("around", String(opts.around));
    }
    const q = qs.toString();
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "GET",
      `/chats/${encodeURIComponent(chatId)}${q ? `?${q}` : ""}`,
    );
  }

  getChatQueryIndex(chatId: string) {
    return requestJson<{
      entries: Array<{ event_index: number; text: string; ts?: string | number }>;
    }>(
      this.requireHandle(),
      "GET",
      `/chats/${encodeURIComponent(chatId)}/query-index`,
    );
  }

  patchChat(
    chatId: string,
    patch: {
      title?: string;
      pinned?: boolean;
      archived?: boolean;
      group_id?: string | null;
      model_route?: ModelRoute;
    },
  ) {
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "PATCH",
      `/chats/${encodeURIComponent(chatId)}`,
      patch,
    );
  }

  listChatGroups() {
    return requestJson<ChatGroup[]>(this.requireHandle(), "GET", "/chat-groups");
  }

  createChatGroup(name: string) {
    return requestJson<ChatGroup>(this.requireHandle(), "POST", "/chat-groups", { name });
  }

  renameChatGroup(groupId: string, name: string) {
    return requestJson<ChatGroup>(
      this.requireHandle(),
      "PATCH",
      `/chat-groups/${encodeURIComponent(groupId)}`,
      { name },
    );
  }

  deleteChatGroup(groupId: string) {
    return requestJson<{ ok: boolean; archived_chats: number }>(
      this.requireHandle(),
      "DELETE",
      `/chat-groups/${encodeURIComponent(groupId)}`,
    );
  }

  reorderChatGroups(groupIds: string[]) {
    return requestJson<ChatGroup[]>(this.requireHandle(), "PUT", "/chat-groups/order", {
      group_ids: groupIds,
    });
  }

  deleteChat(chatId: string) {
    return requestJson<{ ok: boolean }>(
      this.requireHandle(),
      "DELETE",
      `/chats/${encodeURIComponent(chatId)}`,
    );
  }

  forkChat(chatId: string) {
    return requestJson<{ ok: boolean; chat: ChatSummary; chat_id: string }>(
      this.requireHandle(),
      "POST",
      `/chats/${encodeURIComponent(chatId)}/fork`,
    );
  }

  regenerate(chatId: string) {
    return requestJson<{ ok: boolean; task?: string; chat_id?: string; revision?: string }>(
      this.requireHandle(),
      "POST",
      `/chats/${encodeURIComponent(chatId)}/retry-preview`,
    );
  }

  getProviders(opts?: { probe?: boolean }) {
    const probe = opts?.probe ? "1" : "0";
    return requestJson<unknown[]>(
      this.requireHandle(),
      "GET",
      `/providers?probe=${probe}`,
    );
  }

  getSettings() {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "GET", "/settings");
  }

  getSkills() {
    return requestJson<{
      folders: Array<{ path: string; origin: string }>;
      skills: Array<{
        name: string;
        description: string;
        path: string;
        source_dir: string;
        excluded?: boolean;
      }>;
      excluded: string[];
      ignored_dirs: string[];
      auto_discover: boolean;
      /** name → why the skill can't run here (missing binary/env/OS). */
      unavailable?: Record<string, string>;
      /** name → why the skill was blocked by the content scanner. */
      quarantined?: Record<string, string>;
      /** Loader diagnostics (spec violations, oversized/skipped files). */
      warnings?: string[];
    // Personal skill libraries can be large; this is a Settings preview, not
    // a sidecar-health signal. Give its worker scan room to finish.
    }>(this.requireHandle(), "GET", "/skills", undefined, 30_000);
  }

  putSettings(settings: Record<string, unknown>) {
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "PUT",
      "/settings",
      settings,
    );
  }

  verifyKey(provider: string) {
    return requestJson<{ ok: boolean; detail?: string }>(
      this.requireHandle(),
      "POST",
      "/settings/verify-key",
      { provider },
    );
  }

  getDiagnostics() {
    return requestJson<unknown>(this.requireHandle(), "GET", "/diagnostics");
  }

  getGraphifyStatus() {
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "GET",
      "/graphify/status",
    );
  }

  getSkillUsage() {
    return requestJson<import("./protocol").SkillUsageStats>(this.requireHandle(), "GET", "/skills/usage");
  }

  clearSkillUsage() {
    return requestJson<import("./protocol").SkillUsageStats>(this.requireHandle(), "POST", "/skills/usage/clear", {});
  }

  getHarnessOptimizeStatus() {
    return requestJson<import("./protocol").HarnessOptimizeStatus>(
      this.requireHandle(),
      "GET",
      "/skills/harness/status",
    );
  }

  startHarnessOptimize(opts: {
    task: string;
    tasks?: string[];
    k: number;
    mode: "parallel" | "sequential";
    adaptiveProbe: boolean;
    maxUsd?: number;
    reflect?: boolean;
  }) {
    return requestJson<import("./protocol").HarnessOptimizeStatus>(
      this.requireHandle(),
      "POST",
      "/skills/harness/optimize",
      {
        task: opts.task,
        ...(opts.tasks && opts.tasks.length > 0 ? { tasks: opts.tasks } : {}),
        k: opts.k,
        mode: opts.mode,
        adaptive_probe: opts.adaptiveProbe,
        ...(opts.maxUsd != null ? { max_usd: opts.maxUsd } : {}),
        ...(typeof opts.reflect === "boolean" ? { reflect: opts.reflect } : {}),
      },
      30_000,
    );
  }

  cancelHarnessOptimize() {
    return requestJson<import("./protocol").HarnessOptimizeStatus>(
      this.requireHandle(),
      "POST",
      "/skills/harness/cancel",
      {},
    );
  }

  applyHarnessOptimize(opts?: { force?: boolean }) {
    return requestJson<import("./protocol").HarnessOptimizeStatus>(
      this.requireHandle(),
      "POST",
      "/skills/harness/apply",
      opts?.force ? { force: true } : {},
      30_000,
    );
  }

  rollbackHarnessOptimize() {
    return requestJson<import("./protocol").HarnessOptimizeStatus>(
      this.requireHandle(),
      "POST",
      "/skills/harness/rollback",
      {},
      30_000,
    );
  }

  getStats() {
    return requestJson<unknown>(this.requireHandle(), "GET", "/stats");
  }

  getMcp() {
    return requestJson<unknown[]>(this.requireHandle(), "GET", "/mcp");
  }

  restoreSnapshot(snapshotId: string, rel: string) {
    return requestJson<{ ok: boolean; restored?: string }>(
      this.requireHandle(),
      "POST",
      "/snapshots/restore",
      { snapshot_id: snapshotId, rel },
    );
  }

  latestSnapshot(path: string) {
    return requestJson<{ snapshot_id: string; rel: string; path: string }>(
      this.requireHandle(),
      "GET",
      `/snapshots/latest?path=${encodeURIComponent(path)}`,
    );
  }

  listCheckpoints(limit = 30) {
    return requestJson<Array<Record<string, unknown>>>(
      this.requireHandle(),
      "GET",
      `/checkpoints?limit=${limit}`,
    );
  }

  restoreCheckpoint(sha: string, mode: "files" | "conversation" | "both" = "files", chatId?: string) {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/checkpoints/restore", {
      sha,
      mode,
      chat_id: chatId,
    });
  }

  checkpointDiff(lhs: string, rhs?: string) {
    const q = new URLSearchParams({ lhs });
    if (rhs) q.set("rhs", rhs);
    return requestJson<{ ok: boolean; files?: Array<{ status: string; path: string }> }>(
      this.requireHandle(),
      "GET",
      `/checkpoints/diff?${q.toString()}`,
    );
  }

  listModes() {
    return requestJson<Array<{ id: string; name: string }>>(this.requireHandle(), "GET", "/modes");
  }

  compactChat(chatId: string) {
    // Compact may call the LLM for a session summary — far slower than the
    // default 8s JSON timeout used for lightweight sidecar RPCs.
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "POST",
      `/chats/${encodeURIComponent(chatId)}/compact`,
      {},
      180_000,
    );
  }

  unlockChat(chatId: string) {
    return requestJson<Record<string, unknown>>(
      this.requireHandle(),
      "POST",
      `/chats/${encodeURIComponent(chatId)}/unlock`,
      {},
    );
  }

  pauseActiveGoal() {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/goal/pause", {});
  }

  resumeActiveGoal() {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/goal/resume", {});
  }

  async streamChat(
    task: string,
    chatId: string | undefined,
    mode: AgentMode,
    handlers: StreamHandlers,
    model?: string,
    autoApprove?: AutoApprove,
    interaction?: InteractionStyle,
    caveman?: boolean,
    goal?: boolean,
    images?: Array<{ data: string; media_type: string }>,
    files?: Array<{ data: string; media_type: string; name: string }>,
    modelRoute?: ModelRoute,
    retryRevision?: string,
  ): Promise<string | undefined> {
    const handle = this.requireHandle();
    const enableContextObservatory =
      vscode.workspace.getConfiguration("clawagents").get<boolean>("advanced.enableContextObservatory") ?? false;
    const body = JSON.stringify({
      task,
      chat_id: chatId,
      session_id: chatId,
      retry_revision: retryRevision,
      lane: "main",
      mode,
      model: model || undefined,
      model_route: modelRoute,
      auto_approve: autoApprove,
      interaction: interaction || "interactive",
      caveman: Boolean(caveman),
      goal: Boolean(goal),
      enable_context_observatory: enableContextObservatory,
      images: images && images.length > 0 ? images : undefined,
      files: files && files.length > 0 ? files : undefined,
    });

    let resolvedChatId = chatId;
    // Whether the stream delivered a terminal event (done/error/cancelled).
    // Without one the webview would wait on "Running…" forever if the
    // sidecar dies mid-stream.
    let sawTerminal = false;
    const emit = (msg: HostToWebview) => {
      if (msg.type === "done" || msg.type === "error" || msg.type === "cancelled") {
        sawTerminal = true;
      }
      handlers.onEvent(msg);
    };

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: handle.port,
          path: "/chat/stream",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${handle.token}`,
            "Content-Length": Buffer.byteLength(body),
            Accept: "text/event-stream",
          },
          // Socket idle timeout (resets on every byte). The sidecar sends a
          // keep-alive comment every 15s, so 300s of true silence means it is
          // hung/deadlocked — surface an error instead of spinning forever.
          timeout: 300_000,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 400) {
            let errBody = "";
            res.setEncoding("utf8");
            res.on("data", (c: string) => {
              errBody += c;
            });
            res.on("end", () => {
              reject(new Error(`chat/stream HTTP ${res.statusCode}: ${errBody}`));
            });
            return;
          }

          let buffer = "";
          // Same reason as requestJson: never decode chunk by chunk.
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buffer += chunk;
            const parsed = parseSseChunk(buffer);
            buffer = parsed.rest;
            for (const ev of parsed.events) {
              let data: Record<string, unknown> = {};
              try {
                data = ev.data ? (JSON.parse(ev.data) as Record<string, unknown>) : {};
              } catch {
                data = { raw: ev.data };
              }

              if (data.chat_id) {
                resolvedChatId = String(data.chat_id);
              }

              if (ev.event === "agent") {
                const kind = String(data.kind ?? "");
                const payload =
                  typeof data.data === "object" && data.data
                    ? (data.data as Record<string, unknown>)
                    : data;
                const mapped = mapAgentEvent(kind, payload);
                if (mapped) {
                  emit(mapped);
                }
              } else if (ev.event === "permission_required") {
                emit({
                  type: "permission_required",
                  requestId: String(data.request_id ?? ""),
                  tool: String(data.tool ?? "tool"),
                  filePath: data.file_path ? String(data.file_path) : undefined,
                  command: data.command ? String(data.command) : undefined,
                  reason: data.reason ? String(data.reason) : undefined,
                });
              } else if (ev.event === "ask_user_required") {
                emit({
                  type: "ask_user_required",
                  requestId: String(data.request_id ?? ""),
                  question: String(data.question ?? ""),
                  secret: typeof data.secret === "boolean" ? data.secret : undefined,
                  command: data.command ? String(data.command) : undefined,
                });
              } else if (ev.event === "plan_approval_required") {
                emit({
                  type: "plan_approval_required",
                  requestId: String(data.request_id ?? ""),
                  planText: String(data.plan_text ?? ""),
                });
              } else if (ev.event === "plan_approved") {
                emit({
                  type: "plan_approved",
                  mode: (data.mode as "ask" | "read_only" | "auto" | "full_access") || "auto",
                });
              } else if (ev.event === "file_changed") {
                emit({
                  type: "file_changed",
                  path: String(data.path ?? ""),
                  snapshotId: data.snapshot_id ? String(data.snapshot_id) : undefined,
                  snapshotRel: data.snapshot_rel ? String(data.snapshot_rel) : undefined,
                });
              } else if (ev.event === "efficiency") {
                emit({ type: "efficiency", efficiency: normalizeEfficiency(data.efficiency) });
              } else if (ev.event === "usage") {
                const usageObj = data as Record<string, unknown>;
                emit({
                  type: "usage",
                  efficiency: normalizeEfficiency(data.efficiency),
                  promptTokens: num(data.prompt_tokens),
                  completionTokens: num(data.completion_tokens),
                  totalTokens: num(data.total_tokens),
                  cachedInputTokens: num(
                    data.cached_input_tokens ?? data.cache_read_tokens,
                  ),
                  cacheCreationTokens: num(
                    data.cache_creation_tokens ?? data.cache_write_tokens,
                  ),
                  lastInputTokens: num(data.last_input_tokens),
                  runCostUsd: num(usageObj.run_cost_usd),
                  sessionCostUsd: num(usageObj.session_cost_usd),
                  requestCount: num(data.request_count),
                  maxInputTokens: num(data.max_input_tokens),
                  longContextRequestCount: num(data.long_context_request_count),
                  nextPromptEstTokens: num(data.next_prompt_est_tokens),
                  ttftMs: num(data.time_to_first_token_ms ?? data.ttftMs),
                  avgTtftMs: num(data.avg_ttft_ms ?? data.avgTtftMs),
                  decodeTps: num(data.decode_tokens_per_sec ?? data.decodeTps),
                  steadyDecodeTps: num(data.steady_decode_tps ?? data.steadyDecodeTps),
                  maxStepMs: num(data.max_step_ms ?? data.maxStepMs),
                  cacheHitRatio: num(data.cache_hit_ratio ?? data.cacheHitRatio),
                });
              } else if (ev.event === "done") {
                const usageObj =
                  data.usage && typeof data.usage === "object"
                    ? (data.usage as Record<string, unknown>)
                    : {};
                emit({
                  type: "done",
                  status: String(data.status ?? "done"),
                  result: data.result != null ? String(data.result) : undefined,
                  iterations:
                    typeof data.iterations === "number" ? data.iterations : undefined,
                  usage: data.usage,
                  runCostUsd: num(usageObj.run_cost_usd),
                  sessionCostUsd: num(usageObj.session_cost_usd),
                });
              } else if (ev.event === "error") {
                emit({
                  type: "error",
                  message: String(data.error ?? data.message ?? "Stream error"),
                });
              } else if (ev.event === "started" || ev.event === "queued") {
                emit({
                  type: "status",
                  message: ev.event === "queued" ? "Queued…" : "Running…",
                });
              } else if (ev.event === "stranded_interject") {
                const prompts = Array.isArray(data.prompts)
                  ? data.prompts.map((p: unknown) => String(p)).filter(Boolean)
                  : [];
                emit({
                  type: "stranded_interject",
                  prompts,
                });
              }
            }
          });
          res.on("end", () => {
            if (!sawTerminal) {
              emit({
                type: "error",
                message:
                  "Stream ended without completion — the sidecar may have crashed or restarted. Check Output → ClawAgents Sidecar.",
              });
            }
            resolve();
          });
          res.on("error", reject);
        },
      );

      req.on("timeout", () => {
        emit({
          type: "error",
          message:
            "No data from the sidecar for 300s (keep-alives stopped) — it looks hung. Try Restart Sidecar.",
        });
        req.destroy();
        resolve();
      });
      req.on("error", reject);
      if (handlers.signal) {
        const onAbort = () => {
          req.destroy();
          emit({ type: "cancelled" });
          resolve();
        };
        if (handlers.signal.aborted) {
          onAbort();
          return;
        }
        handlers.signal.addEventListener("abort", onAbort, { once: true });
      }
      req.write(body);
      req.end();
    });

    return resolvedChatId;
  }

  async resolvePermission(
    requestId: string,
    decision: "allow_once" | "allow_always" | "deny",
  ): Promise<void> {
    await requestJson(this.requireHandle(), "POST", `/permissions/${encodeURIComponent(requestId)}`, {
      decision,
    });
  }

  async resolveAskUser(
    requestId: string,
    opts: { answer?: string; skip?: boolean },
  ): Promise<void> {
    await requestJson(this.requireHandle(), "POST", `/ask_user/${encodeURIComponent(requestId)}`, {
      answer: opts.answer,
      skip: Boolean(opts.skip),
    });
  }

  async resolvePlanApproval(
    requestId: string,
    decision: "approve" | "request_changes" | "reject",
    comment?: string,
  ): Promise<void> {
    await requestJson(
      this.requireHandle(),
      "POST",
      `/plan_approvals/${encodeURIComponent(requestId)}`,
      { decision, comment: comment || "" },
    );
  }

  async cancel(chatId?: string): Promise<{
    ok: boolean;
    chat_id?: string;
    cancelled_runs?: number;
    stranded_prompts?: string[];
  }> {
    const handle = this.getHandle();
    if (!handle) {
      return { ok: false };
    }
    try {
      return await requestJson<{
        ok: boolean;
        chat_id?: string;
        cancelled_runs?: number;
        stranded_prompts?: string[];
      }>(
        handle,
        "POST",
        "/cancel",
        chatId ? { chat_id: chatId } : {},
      );
    } catch {
      return { ok: false };
    }
  }

  async interject(text: string, chatId?: string): Promise<{ ok: boolean; applied?: number }> {
    return requestJson(this.requireHandle(), "POST", "/interject", {
      text,
      ...(chatId ? { chat_id: chatId } : {}),
    });
  }

  listJobs(chatId?: string) {
    const q = chatId ? `?chat_id=${encodeURIComponent(chatId)}` : "";
    return requestJson<{ ok: boolean; jobs?: JobSummary[]; running?: number }>(
      this.requireHandle(),
      "GET",
      `/jobs${q}`,
    );
  }

  jobOutput(jobId: string) {
    return requestJson<{
      ok: boolean;
      job?: JobSummary & { stdout: string; stderr: string };
      error?: string;
    }>(this.requireHandle(), "GET", `/jobs/${encodeURIComponent(jobId)}`);
  }

  stopJob(jobId: string) {
    return requestJson<{ ok: boolean; job?: JobSummary; error?: string }>(
      this.requireHandle(),
      "POST",
      `/jobs/${encodeURIComponent(jobId)}/stop`,
    );
  }

  getPinnedContext(chatId?: string) {
    const query = chatId ? `?chat_id=${encodeURIComponent(chatId)}` : "";
    return requestJson<{
      ok: boolean;
      text?: string;
      all_conversations?: boolean;
      chat_id?: string;
    }>(this.requireHandle(), "GET", `/pinned${query}`);
  }

  setPinnedContext(text: string, chatId: string | undefined, allConversations: boolean) {
    return requestJson<{
      ok: boolean;
      text?: string;
      error?: string;
      all_conversations?: boolean;
      chat_id?: string;
    }>(
      this.requireHandle(),
      "PUT",
      "/pinned",
      { text, chat_id: chatId, all_conversations: allConversations },
    );
  }

  listHunks(path?: string) {
    const q = path ? `?path=${encodeURIComponent(path)}` : "";
    return requestJson<{ ok: boolean; hunks?: Array<Record<string, unknown>>; error?: string }>(
      this.requireHandle(),
      "GET",
      `/hunks${q}`,
    );
  }

  acceptHunk(hunkId?: string, path?: string) {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/hunks/accept", {
      hunk_id: hunkId,
      path,
    });
  }

  rejectHunk(hunkId: string) {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/hunks/reject", {
      hunk_id: hunkId,
    });
  }

  listRewindSnapshots() {
    return requestJson<{
      ok: boolean;
      snapshots?: Array<Record<string, unknown>>;
      error?: string;
    }>(this.requireHandle(), "GET", "/rewind");
  }

  rewindToPrompt(promptIndex: number, chatId?: string) {
    return requestJson<Record<string, unknown>>(this.requireHandle(), "POST", "/rewind", {
      prompt_index: promptIndex,
      ...(chatId ? { chat_id: chatId } : {}),
    });
  }
}
