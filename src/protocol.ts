import type { HumanTimingTotals } from "./humanTiming";
import type { Efficiency } from "./efficiency";
/** Typed messages between the extension host and the webview. */

/**
 * Checkpoint restore, attributed-hunk review, and prompt rewind are retained
 * for future work but are intentionally unavailable in the product for now.
 * Keep this shared gate false until their UX and restore semantics are ready.
 */
export const ADVANCED_RESTORE_FEATURES_AVAILABLE = false;

export type SkillUsageStats = {
  enabled: boolean;
  skills: Array<{ name: string; loads: number; chats: number; last_used: number }>;
};

export type HarnessOptimizeStatus = {
  ok: boolean;
  state: "idle" | "running" | "completed" | "failed" | "cancelled";
  run_id?: string | null;
  task?: string;
  tasks?: string[];
  k?: number;
  mode?: "parallel" | "sequential";
  adaptive_probe?: boolean;
  max_usd?: number | null;
  reflect?: boolean;
  started_at?: number | null;
  ended_at?: number | null;
  error?: string | null;
  stages?: Array<Record<string, unknown>>;
  ledger?: Record<string, unknown> | null;
  chosen?: string | null;
  selection?: Record<string, unknown> | null;
  diff_summary?: string;
  unified_diffs?: Record<string, string>;
  has_changes?: boolean;
  applied?: Record<string, unknown> | null;
  rolled_back?: boolean;
  experience?: Record<string, unknown> | null;
  conflict?: boolean;
};

export type AgentMode = "ask" | "read_only" | "auto" | "full_access";

/** How the agent talks to you during a turn. */
export type InteractionStyle = "interactive" | "auto";

export type AutoApprove = {
  edit: boolean;
  /** Shell `execute` and other write-class tools. */
  execute: boolean;
  /**
   * Context Mode code execution (ctx_execute / ctx_execute_file /
   * ctx_batch_execute / ctx_purge / ctx_upgrade). Gated separately from
   * `execute`: these run arbitrary code and are not sandboxed.
   */
  ctx: boolean;
  web: boolean;
  /** browser_* tools (requires Settings → Browser tools). */
  browser: boolean;
};

/** Non-secret model routing pinned to one conversation.
 *
 * Endpoint, TLS and credentials deliberately remain workspace settings. A
 * conversation may select a model provider, but must not silently replace the
 * user's configured OpenAI-compatible gateway.
 */
export type ModelRoute = {
  provider: string;
  model: string;
  reasoning_effort?: string;
  bedrock_mode?: "iam" | "mantle" | "bag";
  aws_region?: string;
  aws_profile?: string;
  wire_api?: string;
  fast_mode?: boolean;
};

export type ConversationTiming = {
  created_at?: number;
  last_activity_at?: number;
  tracked_since?: number | null;
  cumulative_ms: number;
  last_run_ms?: number | null;
  run_count: number;
  active_runs: number;
  sampled_at: number;
};

export type ChatSummary = {
  id: string;
  title: string;
  mode?: AgentMode;
  updated_at?: number;
  pinned?: boolean;
  archived?: boolean;
  group_id?: string;
  message_count?: number;
  session_cost_usd?: number;
  session_prompt_tokens?: number;
  session_completion_tokens?: number;
  session_total_tokens?: number;
  model_route?: ModelRoute;
  /** Ephemeral extension-host state; never persisted by the sidecar. */
  running?: boolean;
};

export type ChatGroup = {
  id: string;
  name: string;
};

/** A compact, stable pointer to a user-authored message in the UI event log. */
export type QueryIndexEntry = {
  /** Zero-based event position in the persisted conversation log. */
  eventIndex: number;
  /** Plain-text preview, intentionally capped by the sidecar. */
  text: string;
  timestamp?: string;
};

export type HostToWebview =
  | { type: "human_timing_enabled"; enabled: boolean }
  | { type: "human_timing"; chatId: string; totals: HumanTimingTotals }
  | { type: "conversation_timing"; timing: ConversationTiming; chatId?: string }
  | { type: "clipboard_result"; requestId: string; ok: boolean }
  | { type: "gemma_local_status"; phase: string; message: string; endpoint?: string }
  | {
      type: "ready";
      workspace?: string;
      model?: string;
      mode: AgentMode;
      interaction?: InteractionStyle;
      caveman?: boolean;
      goal?: boolean;
      hasApiKey: boolean;
      hasTavilyKey?: boolean;
      hasBedrockKey?: boolean;
      hasAwsCreds?: boolean;
      hasOpenAIKey?: boolean;
      hasAnthropicKey?: boolean;
      hasGeminiKey?: boolean;
      hasXaiKey?: boolean;
      sidecar: "stopped" | "running";
      chatId?: string;
      chats?: ChatSummary[];
      chatGroups?: ChatGroup[];
      settings?: Record<string, unknown>;
      providers?: unknown[];
      diagnostics?: unknown;
      stats?: unknown;
      mcp?: unknown[];
      /** Prefer Settings / clawagents.includeContextByDefault for the Context checkbox. */
      includeContextByDefault?: boolean;
    }
  | { type: "status"; message: string; chatId?: string }
  | { type: "view_hidden" }
  | { type: "user_echo"; text: string; chatId?: string }
  | { type: "assistant_delta"; delta: string; chatId?: string }
  /** Discard the assistant text streamed so far in this turn; the model
   *  stream was retried and is being re-sent from the start. */
  | { type: "assistant_reset"; chatId?: string }
  | { type: "assistant_message"; text: string; chatId?: string }
  | { type: "tool_started"; id: string; name: string; args?: unknown; filePath?: string; chatId?: string }
  | {
      type: "tool_completed";
      id: string;
      name: string;
      success: boolean;
      output?: string;
      filePath?: string;
      chatId?: string;
    }
  | {
      type: "permission_required";
      requestId: string;
      tool: string;
      filePath?: string;
      command?: string;
      reason?: string;
      chatId?: string;
    }
  | {
      type: "ask_user_required";
      requestId: string;
      question: string;
      secret?: boolean;
      command?: string;
      chatId?: string;
    }
  | {
      type: "plan_approval_required";
      requestId: string;
      planText: string;
      chatId?: string;
    }
  | { type: "plan_approved"; mode?: AgentMode; chatId?: string }
  | {
      type: "file_changed";
      path: string;
      snapshotId?: string;
      snapshotRel?: string;
      chatId?: string;
    }
  | {
      type: "usage";
      efficiency?: Efficiency;
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      cachedInputTokens?: number;
      cacheCreationTokens?: number;
      runCostUsd?: number;
      sessionCostUsd?: number;
      lastInputTokens?: number;
      requestCount?: number;
      maxInputTokens?: number;
      longContextRequestCount?: number;
      nextPromptEstTokens?: number;
      ttftMs?: number;
      avgTtftMs?: number;
      decodeTps?: number;
      steadyDecodeTps?: number;
      maxStepMs?: number;
      cacheHitRatio?: number;
      chatId?: string;
    }
  | {
      type: "efficiency";
      efficiency?: Efficiency;
      chatId?: string;
    }
  | {
      type: "compact_progress";
      phase: string;
      message?: string;
      chatId?: string;
    }
  | {
      type: "checkpoint";
      sha: string;
      tool?: string;
      phase?: string;
      label?: string;
      messageCount?: number;
      ts?: number;
      chatId?: string;
    }
  | {
      type: "done";
      status: string;
      result?: string;
      iterations?: number;
      usage?: unknown;
      sessionCostUsd?: number;
      runCostUsd?: number;
      chatId?: string;
    }
  | { type: "error"; message: string; chatId?: string }
  | { type: "cancelled"; chatId?: string }
  | {
      type: "chat_attention";
      chatId: string;
      reason?: "permission" | "ask" | "plan_approval";
      clear?: boolean;
    }
  | { type: "prepend"; text: string }
  | {
      type: "restore";
      timing?: ConversationTiming;
      usage?: Extract<HostToWebview, { type: "usage" }>;
      items: unknown[];
      draft?: string;
      mode: AgentMode;
      chatId?: string | null;
      /** Chat title from meta (used for fork banner; may precede chats list refresh). */
      chatTitle?: string;
      /** Allows an intentional fork or new-chat restore to replace the currently displayed chat. */
      restoreReason?: "fork" | "new_chat";
      autoApprove?: AutoApprove;
      interaction?: InteractionStyle;
      caveman?: boolean;
      goal?: boolean;
      /** Whether this conversation currently owns an active stream. */
      busy?: boolean;
      sessionCostUsd?: number;
      /** Absolute offset of first restored event in the UI log. */
      pageGeneration?: number;
      eventsOffset?: number;
      eventsTotal?: number;
      eventsHasMore?: boolean;
      modelRoute?: ModelRoute;
    }
  | {
      type: "prepend_items";
      chatId: string;
      pageGeneration: number;
      before: number;
      items: unknown[];
      eventsOffset: number;
      eventsTotal?: number;
      eventsHasMore: boolean;
    }
  | {
      /** Replaces the mounted transcript with the page surrounding a query. */
      type: "jump_to_query";
      chatId: string;
      pageGeneration: number;
      targetEventIndex: number;
      items: unknown[];
      eventsOffset: number;
      eventsTotal?: number;
      eventsHasMore: boolean;
    }
  | { type: "query_index"; chatId: string; entries: QueryIndexEntry[] }
  | { type: "chats"; chats: ChatSummary[]; chatId?: string }
  | { type: "chat_groups"; groups: ChatGroup[] }
  | { type: "chat_model_route"; chatId: string; modelRoute: ModelRoute }
  | { type: "model_changed"; chatId: string; text: string }
  /** A temporary fork rendered in the webview's side-chat overlay. */
  | {
      type: "side_chat_open";
      /** Conversation whose overlay owns this temporary fork. */
      parentChatId: string;
      chatId: string;
      title?: string;
      items: unknown[];
      mode: AgentMode;
      modelRoute?: ModelRoute;
    }
  | { type: "thread_run_state"; chatId: string; running: boolean }
  | {
      type: "settings";
      settings: Record<string, unknown>;
      providers?: unknown[];
      /** Present on save replies; absent on unsolicited load/ready pushes. */
      saveOutcome?: "ok" | "cancelled";
      /** Echoes the originating save request; orders replies deterministically. */
      revision?: number;
      /** Host key presence (SecretStorage + workspace .env + shell). */
      hasApiKey?: boolean;
      hasTavilyKey?: boolean;
      hasBedrockKey?: boolean;
      hasAwsCreds?: boolean;
      hasOpenAIKey?: boolean;
      hasAnthropicKey?: boolean;
      hasGeminiKey?: boolean;
      hasXaiKey?: boolean;
    }
  | {
      type: "skills_preview";
      folders: Array<{ path: string; origin: string }>;
      skills: Array<{
        name: string;
        description: string;
        when_to_use?: string;
        paths?: string[];
        path: string;
        source_dir: string;
        excluded?: boolean;
      }>;
      excluded: string[];
      ignored_dirs: string[];
      auto_discover: boolean;
      unavailable?: Record<string, string>;
      /** Skill name → quarantine reason from the sidecar's load-time content scan. */
      quarantined?: Record<string, string>;
      warnings?: string[];
    }
  | { type: "skill_dir_picked"; path: string }
  // Image attachments pending for the next send (chip metadata only — the
  // base64 bytes stay in the extension host and never touch the webview).
  | { type: "images_pending"; images: Array<{ id: string; name: string }> }
  // File attachments (PDF/DOCX) pending for the next send — same contract.
  | { type: "files_pending"; files: Array<{ id: string; name: string }> }
  | { type: "attachment_staged"; requestId: string }
  | {
      type: "verify_result";
      provider: string;
      ok: boolean;
      detail?: string;
      /** Authoritative key flags after save/clear — prefer over parsing detail. */
      hasApiKey?: boolean;
      hasTavilyKey?: boolean;
      hasBedrockKey?: boolean;
      hasAwsCreds?: boolean;
      hasOpenAIKey?: boolean;
      hasAnthropicKey?: boolean;
      hasGeminiKey?: boolean;
      hasXaiKey?: boolean;
    }
  | { type: "diagnostics"; data: unknown }
  | { type: "graphify_status"; data: Record<string, unknown> }
  | { type: "stats"; data: unknown }
  | { type: "skill_usage"; data: SkillUsageStats }
  | { type: "harness_optimize_status"; data: HarnessOptimizeStatus }
  | {
      type: "bug_report_result";
      ok: boolean;
      detail: string;
    }
  | {
      type: "bug_report_screenshot";
      ok: boolean;
      screenshot?: { name: string; mediaType: string; data: string };
      detail?: string;
    }
  | {
      type: "dictation_state";
      recording: boolean;
      target: "composer" | "bug_report";
      detail?: string;
    }
  | {
      /** Re-focus composer/bug-report after mic QuickPick steals focus. */
      type: "dictation_focus";
      target: "composer" | "bug_report";
    }
  | {
      type: "dictation_result";
      target: "composer" | "bug_report";
      text: string;
    }
  | {
      type: "dictation_error";
      target: "composer" | "bug_report";
      detail: string;
    }
  | { type: "sidecar"; state: "stopped" | "starting" | "running" | "error"; detail?: string }
  | {
      type: "checkpoints";
      checkpoints: Array<Record<string, unknown>>;
      /** When false, refresh the chip only — don't open the panel. Default true. */
      open?: boolean;
    }
  | {
      type: "hunks";
      hunks: Array<Record<string, unknown>>;
      open?: boolean;
    }
  | {
      type: "rewind";
      snapshots: Array<Record<string, unknown>>;
      open?: boolean;
    }
  | {
      type: "stranded_interject";
      prompts: string[];
    }
  | {
      /** Background jobs still alive in the sidecar (long runs that outlived a turn). */
      type: "jobs";
      jobs: JobSummary[];
      running: number;
    }
  | { type: "job_output"; job: JobSummary & { stdout: string; stderr: string } }
  | {
      type: "pinned";
      text: string;
      /** Scope selected for add-on context in this workspace. */
      allConversations: boolean;
      /** Owner used to ignore a late response after conversation navigation. */
      chatId?: string;
    };

/** A detached long-running command, as surfaced to the chat header. */
export type JobSummary = {
  job_id: string;
  chat_id: string | null;
  command: string;
  cwd: string | null;
  pid: number | null;
  running: boolean;
  exit_code: number | null;
  cancelled: boolean;
  elapsed_ms: number;
  started_at: number | null;
  ended_at: number | null;
};

export type WebviewToHost =
  | { type: "set_human_timing"; enabled: boolean }
  | { type: "get_human_timing"; chatId: string }
  | { type: "human_view_focus"; focused: boolean }
  | { type: "human_reading"; active: boolean; chatId: string; background?: boolean }
  | { type: "human_input"; active: boolean; chatId?: string }
  | { type: "get_conversation_timing"; chatId: string }
  | { type: "transcript_selection"; text: string }
  | { type: "copy_text"; requestId: string; text: string }
  | { type: "ready" }
  | {
      type: "send";
      text: string;
      mode: AgentMode;
      includeContext: boolean;
      chatId?: string;
      autoApprove?: AutoApprove;
      model?: string;
      modelRoute?: ModelRoute;
      interaction?: InteractionStyle;
      caveman?: boolean;
      goal?: boolean;
    }
  | { type: "cancel"; chatId?: string }
  | {
      type: "permission";
      requestId: string;
      decision: "allow_once" | "allow_always" | "deny";
    }
  | { type: "ask_user_reply"; requestId: string; answer?: string; skip?: boolean }
  | {
      type: "plan_approval";
      requestId: string;
      decision: "approve" | "request_changes" | "reject";
      comment?: string;
    }
  | { type: "clear" }
  | { type: "new_chat" }
  | { type: "deselect_chat" }
  | { type: "fork_chat"; chatId?: string }
  | { type: "open_side_chat"; chatId?: string }
  | { type: "close_side_chat"; chatId: string }
  | { type: "select_chat"; chatId: string }
  | { type: "set_chat_model_route"; chatId: string; modelRoute: ModelRoute }
  | { type: "load_older_chat"; chatId?: string; pageGeneration?: number; before?: number }
  | { type: "load_query_index" }
  | { type: "jump_to_query"; eventIndex: number }
  | { type: "delete_chat"; chatId: string }
  | { type: "delete_chats"; chatIds: string[] }
  | { type: "rename_chat"; chatId: string; title: string }
  | { type: "pin_chat"; chatId: string; pinned: boolean }
  | { type: "pin_chats"; chatIds: string[]; pinned: boolean }
  | { type: "archive_chat"; chatId: string; archived: boolean }
  | { type: "archive_chats"; chatIds: string[]; archived: boolean }
  | { type: "create_chat_group" }
  | { type: "rename_chat_group"; groupId: string }
  | { type: "delete_chat_group"; groupId: string }
  | { type: "reorder_chat_groups"; groupIds: string[] }
  | { type: "move_chats_to_group"; chatIds: string[]; groupId: string | null }
  | { type: "search_chats"; query: string }
  | { type: "regenerate"; chatId?: string }
  | { type: "set_mode"; mode: AgentMode }
  | { type: "set_interaction"; interaction: InteractionStyle }
  | { type: "set_goal"; goal: boolean }
  | { type: "insert_context"; kind: "file" | "selection" | "problems" | "editors" | "terminal" | "git" }
  | { type: "attach_uris"; uris: string[] }
  | {
      type: "attach_local_files";
      requestId: string;
      files: Array<{ name: string; mediaType: string; data: string }>;
    }
  | { type: "pick_attach_files" }
  | { type: "remove_image"; id: string }
  | { type: "clear_images" }
  | { type: "remove_file"; id: string }
  | { type: "clear_files" }
  | { type: "open_file"; path: string; line?: number }
  | { type: "diff_snapshot"; path: string; snapshotId?: string; snapshotRel?: string }
  | { type: "restore_snapshot"; snapshotId: string; rel: string }
  | { type: "restore_checkpoint"; sha: string; mode: "files" | "conversation" | "both" }
  | { type: "compact_chat" }
  | { type: "unlock_chat" }
  | { type: "list_checkpoints"; open?: boolean }
  | { type: "list_hunks"; open?: boolean }
  | { type: "accept_hunk"; hunkId?: string; path?: string }
  | { type: "reject_hunk"; hunkId: string }
  | { type: "list_rewind"; open?: boolean }
  | { type: "rewind_to"; promptIndex: number }
  | { type: "interject"; text: string; chatId?: string }
  | { type: "setup_local_gemma" }
  | { type: "stop_local_gemma" }
  | { type: "restart_sidecar" }
  | { type: "select_python" }
  | { type: "install_python_deps" }
  | { type: "load_settings" }
  | { type: "save_settings"; revision: number; settings: Record<string, unknown> }
  | { type: "load_skills" }
  | { type: "pick_skill_dir" }
  | { type: "verify_key"; provider: string }
  | { type: "set_api_key" }
  | { type: "set_bedrock_key"; apiKey: string }
  | {
      type: "set_provider_key";
      provider: "openai" | "anthropic" | "gemini" | "bedrock" | "xai" | "tavily";
      apiKey: string;
    }
  | {
      type: "clear_provider_key";
      provider: "openai" | "anthropic" | "gemini" | "bedrock" | "xai" | "tavily";
    }
  | { type: "test_bedrock_gateway"; baseUrl: string; apiKey?: string }
  | {
      type: "test_compatible_endpoint";
      baseUrl: string;
      apiKey?: string;
      style?: "openai" | "bag";
      provider?: string;
    }
  | { type: "clear_api_key" }
  | { type: "load_diagnostics" }
  | {
      type: "graphify_action";
      action:
        | "status"
        | "extract_code"
        | "extract_full"
        | "update"
        | "adopt_upstream"
        | "choose_graph"
        | "merge_graphs"
        | "ensure"
        | "open_folder";
    }
  | { type: "load_stats" }
  | { type: "load_skill_usage" }
  | { type: "clear_skill_usage" }
  | { type: "load_harness_optimize" }
  | {
      type: "start_harness_optimize";
      task: string;
      tasks?: string[];
      k: number;
      mode: "parallel" | "sequential";
      adaptiveProbe: boolean;
      maxUsd?: number;
      reflect?: boolean;
    }
  | { type: "cancel_harness_optimize" }
  | { type: "apply_harness_optimize"; force?: boolean }
  | { type: "rollback_harness_optimize" }
  | {
      type: "persist";
      draft: string;
      mode: AgentMode;
      chatId?: string;
      autoApprove?: AutoApprove;
      interaction?: InteractionStyle;
      caveman?: boolean;
      goal?: boolean;
      /** @deprecated host ignores transcript items */
      items?: unknown[];
    }
  | { type: "queue_send"; text: string; chatId?: string; modelRoute?: ModelRoute }
  | { type: "bug_report_capture_screenshot" }
  | {
      type: "bug_report_submit";
      text: string;
      screenshots: Array<{ name: string; mediaType: string; data: string }>;
    }
  | {
      type: "dictation_toggle";
      target?: "composer" | "bug_report";
      /** Re-show mic QuickPick (e.g. Alt/⌥+Mic). Default: reuse session mic. */
      forcePick?: boolean;
    }
  | { type: "list_jobs" }
  | { type: "job_output"; jobId: string }
  | { type: "stop_job"; jobId: string }
  | { type: "report_job"; jobId: string }
  | { type: "load_pinned" }
  | {
      type: "save_pinned";
      text: string;
      allConversations: boolean;
      chatId?: string;
    };

const NO_PAYLOAD_MESSAGES = new Set([
  "ready", "clear", "new_chat", "deselect_chat", "pick_attach_files",
  "clear_images", "clear_files", "compact_chat", "unlock_chat", "restart_sidecar", "select_python", "install_python_deps", "load_settings", "setup_local_gemma", "stop_local_gemma",
  "load_skills", "pick_skill_dir", "set_api_key", "clear_api_key", "load_diagnostics",
  "load_stats", "load_skill_usage", "clear_skill_usage", "load_harness_optimize", "cancel_harness_optimize", "rollback_harness_optimize", "bug_report_capture_screenshot", "load_query_index",
  "list_jobs", "load_pinned",
]);

/** Pinned context rides every LLM round, so cap it well below a rules budget. */
export const PINNED_CONTEXT_MAX_CHARS = 4000;

/**
 * Plan feedback is a note about a plan, not a replacement for it — the model
 * revises `plan.md` from this. Generous enough for a numbered list of changes,
 * bounded so it can't crowd out the plan itself in the next round.
 */
export const PLAN_FEEDBACK_MAX_CHARS = 4000;

const GRAPHIFY_ACTIONS = new Set([
  "status",
  "extract_code",
  "extract_full",
  "update",
  "adopt_upstream",
  "choose_graph",
  "merge_graphs",
  "ensure",
  "open_folder",
]);
const AGENT_MODES = new Set(["ask", "read_only", "auto", "full_access"]);
const PROVIDERS = new Set(["openai", "anthropic", "gemini", "bedrock", "xai", "tavily"]);
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 1_000_000): value is string {
  return typeof value === "string" && value.length <= max;
}

function optionalText(value: unknown, max = 1_000_000): boolean {
  return value === undefined || text(value, max);
}

function opaqueId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID.test(value) && !value.includes("..");
}

function optionalOpaqueId(value: unknown): boolean {
  return value === undefined || opaqueId(value);
}

function opaqueIds(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length > 0
    && value.length <= 200
    && value.every(opaqueId)
    && new Set(value).size === value.length;
}

function autoApprove(value: unknown): boolean {
  if (value === undefined) return true;
  if (!record(value)) return false;
  return ["edit", "execute", "ctx", "web", "browser"].every(
    (key) => value[key] === undefined || typeof value[key] === "boolean",
  );
}

function modelRoute(value: unknown): boolean {
  if (value === undefined) return true;
  if (!record(value) || !text(value.provider, 64) || !text(value.model, 256)) return false;
  if (!/^(auto|openai|anthropic|gemini|bedrock|ollama|xai|meta|profile:[A-Za-z0-9._-]+)$/.test(value.provider)) {
    return false;
  }
  return optionalText(value.reasoning_effort, 32)
    && optionalText(value.bedrock_mode, 16)
    && optionalText(value.aws_region, 128)
    && optionalText(value.aws_profile, 256)
    && optionalText(value.wire_api, 64)
    && (value.fast_mode === undefined || typeof value.fast_mode === "boolean");
}

/** Decode the untrusted webview message before it reaches extension authority. */
export function parseWebviewToHost(value: unknown): WebviewToHost | undefined {
  if (!record(value) || typeof value.type !== "string") return undefined;
  const type = value.type;
  if (NO_PAYLOAD_MESSAGES.has(type)) return value as WebviewToHost;
  switch (type) {
    case "transcript_selection":
      return text(value.text) ? value as WebviewToHost : undefined;
    case "copy_text":
      return opaqueId(value.requestId) && text(value.text)
        ? value as WebviewToHost : undefined;
    case "send":
      return text(value.text) && AGENT_MODES.has(String(value.mode))
        && typeof value.includeContext === "boolean" && optionalOpaqueId(value.chatId)
        && autoApprove(value.autoApprove) && optionalText(value.model, 256)
        && modelRoute(value.modelRoute)
        && (value.interaction === undefined || value.interaction === "interactive" || value.interaction === "auto")
        && (value.caveman === undefined || typeof value.caveman === "boolean")
        && (value.goal === undefined || typeof value.goal === "boolean")
        ? value as WebviewToHost : undefined;
    case "queue_send":
      return text(value.text) && optionalOpaqueId(value.chatId) && modelRoute(value.modelRoute)
        ? value as WebviewToHost : undefined;
    case "cancel":
      return optionalOpaqueId(value.chatId)
        ? value as WebviewToHost
        : undefined;
    case "bug_report_submit":
      return text(value.text, 100_000)
        && Array.isArray(value.screenshots)
        && value.screenshots.length <= 6
        && value.screenshots.every(
          (file) =>
            record(file)
            && text(file.name, 512)
            && text(file.mediaType, 128)
            && text(file.data, 14_000_000),
        )
        ? value as WebviewToHost
        : undefined;
    case "dictation_toggle":
      return (value.target === undefined
        || value.target === "composer"
        || value.target === "bug_report")
        && (value.forcePick === undefined || typeof value.forcePick === "boolean")
        ? value as WebviewToHost
        : undefined;
    case "permission":
      return opaqueId(value.requestId) && ["allow_once", "allow_always", "deny"].includes(String(value.decision))
        ? value as WebviewToHost : undefined;
    case "ask_user_reply":
      return opaqueId(value.requestId) && optionalText(value.answer)
        && (value.skip === undefined || typeof value.skip === "boolean")
        ? value as WebviewToHost : undefined;
    case "plan_approval":
      return opaqueId(value.requestId)
        && ["approve", "request_changes", "reject"].includes(String(value.decision))
        && optionalText(value.comment, PLAN_FEEDBACK_MAX_CHARS)
        ? value as WebviewToHost : undefined;
    case "graphify_action":
      return GRAPHIFY_ACTIONS.has(String(value.action))
        ? value as WebviewToHost
        : undefined;
    case "start_harness_optimize":
      return text(value.task, 20_000)
        && value.task.trim().length > 0
        && (value.tasks === undefined
          || (Array.isArray(value.tasks)
            && value.tasks.length <= 20
            && value.tasks.every((item) => text(item, 10_000) && item.trim().length > 0)))
        && typeof value.k === "number"
        && Number.isInteger(value.k)
        && value.k >= 1
        && value.k <= 3
        && (value.mode === "parallel" || value.mode === "sequential")
        && typeof value.adaptiveProbe === "boolean"
        && (value.maxUsd === undefined
          || (typeof value.maxUsd === "number" && Number.isFinite(value.maxUsd) && value.maxUsd > 0 && value.maxUsd <= 1000))
        && (value.reflect === undefined || typeof value.reflect === "boolean")
        ? value as WebviewToHost
        : undefined;
    case "apply_harness_optimize":
      if (value.force === undefined) return { type: "apply_harness_optimize" };
      return typeof value.force === "boolean"
        ? { type: "apply_harness_optimize", force: value.force }
        : undefined;
    case "set_human_timing":
      return typeof value.enabled === "boolean" ? value as WebviewToHost : undefined;
    case "human_view_focus":
      return typeof value.focused === "boolean" ? value as WebviewToHost : undefined;
    case "human_reading":
      return typeof value.active === "boolean" && opaqueId(value.chatId)
        && (value.background === undefined || typeof value.background === "boolean")
        ? value as WebviewToHost : undefined;
    case "human_input":
      return typeof value.active === "boolean" && optionalOpaqueId(value.chatId)
        ? value as WebviewToHost : undefined;
    case "get_human_timing": case "get_conversation_timing": case "select_chat": case "delete_chat":
      return opaqueId(value.chatId) ? value as WebviewToHost : undefined;
    case "regenerate":
      return optionalOpaqueId(value.chatId) ? value as WebviewToHost : undefined;
    case "load_older_chat":
      return optionalOpaqueId(value.chatId)
        && (value.before === undefined || (Number.isSafeInteger(value.before) && Number(value.before) > 0))
        && (value.pageGeneration === undefined || Number.isSafeInteger(value.pageGeneration))
        ? value as WebviewToHost : undefined;
    case "jump_to_query":
      return Number.isInteger(value.eventIndex) && Number(value.eventIndex) >= 0
        ? value as WebviewToHost : undefined;
    case "set_chat_model_route":
      return opaqueId(value.chatId) && modelRoute(value.modelRoute)
        ? value as WebviewToHost : undefined;
    case "delete_chats":
      return opaqueIds(value.chatIds) ? value as WebviewToHost : undefined;
    case "rename_chat":
      return opaqueId(value.chatId) && text(value.title, 200)
        ? value as WebviewToHost
        : undefined;
    case "pin_chat":
      return opaqueId(value.chatId) && typeof value.pinned === "boolean"
        ? value as WebviewToHost
        : undefined;
    case "pin_chats":
      return opaqueIds(value.chatIds) && typeof value.pinned === "boolean"
        ? value as WebviewToHost
        : undefined;
    case "archive_chat":
      return opaqueId(value.chatId) && typeof value.archived === "boolean"
        ? value as WebviewToHost
        : undefined;
    case "archive_chats":
      return opaqueIds(value.chatIds) && typeof value.archived === "boolean"
        ? value as WebviewToHost
        : undefined;
    case "create_chat_group":
      return { type: "create_chat_group" };
    case "rename_chat_group":
    case "delete_chat_group":
      return opaqueId(value.groupId) ? value as WebviewToHost : undefined;
    case "reorder_chat_groups":
      return opaqueIds(value.groupIds) ? value as WebviewToHost : undefined;
    case "move_chats_to_group":
      return opaqueIds(value.chatIds)
        && (value.groupId === null || opaqueId(value.groupId))
        ? value as WebviewToHost
        : undefined;
    case "fork_chat":
    case "open_side_chat":
      return (value.chatId === undefined || opaqueId(value.chatId))
        ? value as WebviewToHost : undefined;
    case "close_side_chat":
      return opaqueId(value.chatId) ? value as WebviewToHost : undefined;
    case "search_chats":
      return text(value.query, 10_000) ? value as WebviewToHost : undefined;
    case "set_mode":
      return AGENT_MODES.has(String(value.mode)) ? value as WebviewToHost : undefined;
    case "set_interaction":
      return value.interaction === "interactive" || value.interaction === "auto"
        ? value as WebviewToHost : undefined;
    case "set_goal":
      return typeof value.goal === "boolean" ? value as WebviewToHost : undefined;
    case "insert_context":
      return ["file", "selection", "problems", "editors", "terminal", "git"].includes(String(value.kind))
        ? value as WebviewToHost : undefined;
    case "attach_uris":
      return Array.isArray(value.uris) && value.uris.length <= 12 && value.uris.every((uri) => text(uri, 16_384))
        ? value as WebviewToHost : undefined;
    case "attach_local_files":
      return opaqueId(value.requestId) && Array.isArray(value.files) && value.files.length <= 12
        && value.files.every((file) => record(file) && text(file.name, 512)
          && text(file.mediaType, 128) && text(file.data, 14_000_000))
        ? value as WebviewToHost : undefined;
    case "remove_image": case "remove_file":
      return opaqueId(value.id) ? value as WebviewToHost : undefined;
    case "open_file":
      return text(value.path, 32_768)
        && (value.line === undefined || (Number.isInteger(value.line) && Number(value.line) > 0))
        ? value as WebviewToHost : undefined;
    case "diff_snapshot":
      return text(value.path, 32_768) && optionalText(value.snapshotId, 128) && optionalText(value.snapshotRel, 32_768)
        ? value as WebviewToHost : undefined;
    case "restore_snapshot":
      return opaqueId(value.snapshotId) && text(value.rel, 32_768) ? value as WebviewToHost : undefined;
    case "restore_checkpoint":
      return text(value.sha, 256) && ["files", "conversation", "both"].includes(String(value.mode))
        ? value as WebviewToHost : undefined;
    case "list_checkpoints":
      return value.open === undefined || typeof value.open === "boolean" ? value as WebviewToHost : undefined;
    case "list_hunks":
      return value.open === undefined || typeof value.open === "boolean" ? value as WebviewToHost : undefined;
    case "accept_hunk":
      return optionalText(value.hunkId, 256)
        && (value.path === undefined || (text(value.path, 32_768) && !String(value.path).includes("..") && !String(value.path).startsWith("/")))
        ? value as WebviewToHost : undefined;
    case "reject_hunk":
      return text(value.hunkId, 256) ? value as WebviewToHost : undefined;
    case "list_rewind":
      return value.open === undefined || typeof value.open === "boolean" ? value as WebviewToHost : undefined;
    case "rewind_to":
      return typeof value.promptIndex === "number" && Number.isFinite(value.promptIndex) && value.promptIndex >= 0
        ? value as WebviewToHost : undefined;
    case "interject":
      return text(value.text) && optionalOpaqueId(value.chatId)
        ? value as WebviewToHost : undefined;
    case "job_output": case "stop_job": case "report_job":
      return opaqueId(value.jobId) ? value as WebviewToHost : undefined;
    case "save_pinned":
      return text(value.text, PINNED_CONTEXT_MAX_CHARS)
        && typeof value.allConversations === "boolean"
        && optionalOpaqueId(value.chatId)
        && (value.allConversations || opaqueId(value.chatId))
        ? value as WebviewToHost
        : undefined;
    case "save_settings":
      return record(value.settings)
        && typeof value.revision === "number"
        && Number.isSafeInteger(value.revision)
        && value.revision > 0
        ? value as WebviewToHost
        : undefined;
    case "verify_key":
      return text(value.provider, 64) ? value as WebviewToHost : undefined;
    case "set_bedrock_key":
      return text(value.apiKey, 65_536) ? value as WebviewToHost : undefined;
    case "set_provider_key":
      return PROVIDERS.has(String(value.provider)) && text(value.apiKey, 65_536)
        ? value as WebviewToHost : undefined;
    case "clear_provider_key":
      return PROVIDERS.has(String(value.provider)) ? value as WebviewToHost : undefined;
    case "test_bedrock_gateway":
      return text(value.baseUrl, 16_384) && optionalText(value.apiKey, 65_536)
        ? value as WebviewToHost : undefined;
    case "test_compatible_endpoint":
      return text(value.baseUrl, 16_384) && optionalText(value.apiKey, 65_536)
        && (value.style === undefined || value.style === "openai" || value.style === "bag")
        && optionalText(value.provider, 64) ? value as WebviewToHost : undefined;
    case "persist":
      return text(value.draft)
        && AGENT_MODES.has(String(value.mode)) && optionalText(value.chatId, 128)
        && (value.items === undefined || (Array.isArray(value.items) && value.items.length <= 100_000))
        && autoApprove(value.autoApprove)
        && (value.interaction === undefined || value.interaction === "interactive" || value.interaction === "auto")
        && (value.caveman === undefined || typeof value.caveman === "boolean")
        && (value.goal === undefined || typeof value.goal === "boolean")
        ? value as WebviewToHost : undefined;
    default:
      return undefined;
  }
}
