import { HumanTimingMonitor } from "./humanTimingMonitor";
import { mapAgentEvent } from "./gatewayClient";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  buildEditorContext,
  buildGitContext,
  buildProblemsContext,
  buildTerminalContext,
  ExtensionConfig,
  formatFileRef,
  isExternalGraphPath,
  isSafeId,
  isTrustedBaseUrl,
  pathUnderRoot,
  workspaceRoot,
  wrapCurrentFileRef,
  wrapSelectionBlock,
} from "./config";
import { GatewayClient, SidecarHttpError, isChatNotFoundError, isSidecarTransportError } from "./gatewayClient";
import { eventsToItems } from "./chatItems";
import {
  TEXT_ATTACHMENT_MIME_BY_EXT,
  decodeLocalAttachment,
  detectDocumentMediaType,
  detectImageMediaType,
  detectTextDocumentMediaType,
  safeLocalAttachmentName,
} from "./localAttachments";
import { captureBugScreenshot, sendBugReportEmail } from "./bugReport";
import { hostDictation } from "./hostDictation";
import { ensureCompanions } from "./companionDeps";
import {
  adoptUpstreamGraph,
  getGraphifyStatus,
  mergeGraphifyGraphs,
  openGraphifyFolder,
  type GraphifyStatus,
  runGraphifyMode,
} from "./graphifyOps";
import { ADVANCED_RESTORE_FEATURES_AVAILABLE, parseWebviewToHost } from "./protocol";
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
  QueryIndexEntry,
  WebviewToHost,
} from "./protocol";
import { AutoOpenScheduler } from "./autoOpenFiles";
import { DETACHED_POLL_INTERVAL_MS, detachedPollRetryDelay } from "./detachedPoll";
import { DeltaBatcher } from "./deltaBatcher";
import { PendingAttachments } from "./pendingAttachments";
import type { ClaimedAttachments, StagedAttachment } from "./pendingAttachments";
import { isBareFileName, isWorkspaceSearchCandidate } from "./pathReferences";
import { LocalGemmaManager } from "./localGemma";
import { SidecarManager } from "./sidecar";
import { ThreadRunCoordinator } from "./threadRunCoordinator";

export const SIDEBAR_ID = "clawagents.sidebar";
export const SIDEBAR_ACTIVITY_ID = "clawagents.sidebarActivity";
/** True when a (possibly `~`-prefixed) graph path points at a file on disk. */
function graphTargetExists(graphPath: unknown): boolean {
  if (typeof graphPath !== "string" || !graphPath.trim()) {
    return false;
  }
  const raw = graphPath.trim();
  const expanded =
    raw === "~" || raw.startsWith("~/")
      ? path.join(os.homedir(), raw.slice(2))
      : raw;
  try {
    return fs.existsSync(expanded);
  } catch {
    return false;
  }
}

const STATE_KEY = "clawagents.chatState.v2";

const ADVANCED_RESTORE_MESSAGE_TYPES = new Set<WebviewToHost["type"]>([
  "restore_checkpoint",
  "list_checkpoints",
  "list_hunks",
  "accept_hunk",
  "reject_hunk",
  "list_rewind",
  "rewind_to",
]);

const DEFAULT_AUTO_APPROVE: AutoApprove = {
  edit: true,
  execute: true,
  ctx: false,
  web: false,
  browser: false,
};

/** Image file extension → MIME type for chat attachments. */
const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const MAX_PENDING_IMAGES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Document extension → MIME type for chat attachments. PDFs reach the model
 *  natively; .docx is text-extracted by the core. Legacy .doc is not
 *  parseable and stays a plain @path ref. */
const DOC_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const MAX_PENDING_FILES = 4;
const MAX_FILE_ATTACH_BYTES = 10 * 1024 * 1024;

/** Background jobs run for minutes, so a slow poll is enough; it also only
 *  runs while at least one job is alive. */
const JOB_POLL_INTERVAL_MS = 3000;

/** Warn once per session about a non-local base_url from workspace settings. */
let warnedUntrustedBaseUrl = false;

async function warnUntrustedBaseUrl(settings: Record<string, unknown>): Promise<void> {
  if (warnedUntrustedBaseUrl) {
    return;
  }
  const baseUrl = typeof settings.base_url === "string" ? settings.base_url.trim() : "";
  if (!baseUrl || isTrustedBaseUrl(baseUrl)) {
    return;
  }
  warnedUntrustedBaseUrl = true;
  void vscode.window.showWarningMessage(
    `ClawAgents base URL "${baseUrl}" is not localhost — API keys will be sent there. Clear it in Settings if you did not set this.`,
  );
}

type PersistedState = {
  draft: string;
  /** Unsent composer text keyed by conversation. `draft` remains as a
   *  compatibility mirror for state written by older extension versions. */
  drafts?: Record<string, string>;
  mode: AgentMode;
  chatId?: string;
  autoApprove?: AutoApprove;
  interaction?: InteractionStyle;
  caveman?: boolean;
  goal?: boolean;
};

const CREDENTIAL_RESTART_DONE = "sidecar restarted";
const CREDENTIAL_RESTART_DEFERRED =
  "it takes effect when the running turn finishes (the sidecar restarts then)";
type CredentialRestart = typeof CREDENTIAL_RESTART_DONE | typeof CREDENTIAL_RESTART_DEFERRED;

type QueuedTurn = {
  text: string;
  chatId: string;
  includeContext: boolean;
  modelOverride?: string;
  modelRoute?: ModelRoute;
  settings?: TurnSettings;
  /** Attachments staged in this conversation's composer when the turn was
   *  queued. Captured at enqueue so they travel with this turn rather than
   *  with whichever run happens to start next. */
  attachments?: ClaimedAttachments;
};

function modelRouteFromChat(chat: Record<string, unknown> | undefined): ModelRoute | undefined {
  const value = chat?.model_route;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const route = value as Record<string, unknown>;
  if (typeof route.provider !== "string" || typeof route.model !== "string") return undefined;
  const clean: ModelRoute = {
    provider: route.provider,
    model: route.model,
    reasoning_effort: typeof route.reasoning_effort === "string" ? route.reasoning_effort : "",
    fast_mode: route.fast_mode === true,
  };
  for (const key of ["reasoning_effort", "bedrock_mode", "aws_region", "aws_profile", "wire_api"] as const) {
    if (key === "reasoning_effort") continue;
    if (typeof route[key] === "string") clean[key] = route[key] as never;
  }
  return clean;
}

function modelRouteNoticeLabel(route: ModelRoute): string {
  const provider = (() => {
    if (route.provider === "bedrock") {
      const labels: Record<NonNullable<ModelRoute["bedrock_mode"]>, string> = {
        iam: "AWS Bedrock (IAM)",
        mantle: "AWS Bedrock Mantle",
        bag: "AWS Bedrock Gateway",
      };
      return route.bedrock_mode ? labels[route.bedrock_mode] : "AWS Bedrock";
    }
    return {
      auto: "Auto",
      openai: "OpenAI",
      anthropic: "Anthropic",
      gemini: "Google Gemini",
      ollama: "Ollama",
      xai: "xAI",
    }[route.provider] || route.provider;
  })();
  const effort = {
    minimal: "Minimal",
    max: "Max",
    low: "Light",
    medium: "Medium",
    high: "High",
    xhigh: "Extra High",
    none: "None",
  }[route.reasoning_effort || ""];
  return [provider, route.model || "default", effort, route.fast_mode ? "Fast" : ""].filter(Boolean).join(" · ");
}

function isVisibleModelRouteChange(previous: ModelRoute | undefined, next: ModelRoute): boolean {
  if (!previous) return false;
  return ["provider", "model", "reasoning_effort", "bedrock_mode", "fast_mode"].some(
    (key) => previous[key as keyof ModelRoute] !== next[key as keyof ModelRoute],
  );
}

type TurnSettings = Readonly<{
  mode: AgentMode;
  autoApprove: AutoApprove;
  interaction: InteractionStyle;
  caveman: boolean;
  goal: boolean;
}>;

function sessionCostFromChat(chat: Record<string, unknown> | undefined): number | undefined {
  if (!chat) return undefined;
  const v = chat.session_cost_usd ?? chat.sessionCostUsd;
  return typeof v === "number" ? v : undefined;
}

export class ClawAgentsWebviewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = SIDEBAR_ID;

  private view?: vscode.WebviewView;
  private activeChatId: string | undefined;
  /** The conversation shown in the composer. Staged attachments are scoped to
   *  it, so changing it re-syncs the attachment chips to the new composer. */
  private get chatId(): string | undefined {
    return this.activeChatId;
  }
  private set chatId(next: string | undefined) {
    if (next === this.activeChatId) {
      return;
    }
    this.activeChatId = next;
    this.pageGeneration = (this.pageGeneration ?? 0) + 1;
    this.eventsHasMore = false;
    this.eventsOffset = 0;
    this.pendingPage = undefined;
    this.pendingJump = undefined;
    this.postImagesPending();
    this.postFilesPending();
  }
  /** One temporary fork per parent conversation. Hidden overlays keep running. */
  private readonly sideChats = new Map<string, string>();
  private readonly sideChatIds = new Set<string>();
  private readonly sideChatOpenings = new Set<string>();
  /** Composer drafts are workspace-local because chat IDs are workspace-local. */
  private readonly drafts: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  /** Coalesce repeated New clicks while chat creation is in flight. */
  private newChatPromise?: Promise<void>;
  /** Absolute UI-log offset of the oldest event currently shown (for load-older). */
  private eventsOffset = 0;
  private pageGeneration = 0;
  private pendingPage?: symbol;
  private pendingJump?: symbol;
  private eventsHasMore = false;
  private mode: AgentMode;
  private interaction: InteractionStyle = "interactive";
  private caveman = true;
  private goalMode = false;
  private autoApprove: AutoApprove = DEFAULT_AUTO_APPROVE;
  /** Run ownership and follow-up queues are isolated by conversation. */
  private readonly runs = new ThreadRunCoordinator<QueuedTurn>();
  private pendingRetries?: Set<string>;
  /** Last authoritative non-secret model route for each conversation. */
  private readonly modelRoutes = new Map<string, ModelRoute>();
  /** Coalesce concurrent first sends before a brand-new chat has an id. */
  private pendingRunChatPromise?: Promise<string>;
  /** Buffered interactive events (permission / ask / plan approval) for
   *  conversations that are not currently displayed. Keyed by chatId.
   *  Flushed to the webview when the user switches back to that chat. */
  private pendingInteractions: Map<string, HostToWebview[]> = new Map();
  /** Ephemeral events for each active turn. Assistant deltas are coalesced so
   *  switching away and back can reconstruct the unfinished response without
   *  retaining one object per streamed token. */
  private liveRunEvents: Map<string, HostToWebview[]> = new Map();
  /** Conversations whose SSE stream disconnected while the sidecar turn is still running. */
  private readonly detachedChatPollers = new Set<string>();
  private disposed = false;
  /** Pending poll timers, so dispose() can stop them. */
  private readonly detachedPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Attachments staged per conversation (base64 stays host-side). */
  private readonly attachments = new PendingAttachments();
  /** Images staged in the visible composer for its next send. */
  private get pendingImages(): StagedAttachment[] {
    return this.attachments.images(this.chatId);
  }
  private set pendingImages(next: StagedAttachment[]) {
    this.attachments.setImages(this.chatId, next);
  }
  /** Files (PDF/DOCX/text) staged in the visible composer — same contract. */
  private get pendingFiles(): StagedAttachment[] {
    return this.attachments.files(this.chatId);
  }
  private set pendingFiles(next: StagedAttachment[]) {
    this.attachments.setFiles(this.chatId, next);
  }
  private readonly gateway: GatewayClient;
  private readonly humanTiming: HumanTimingMonitor;
  /** Background jobs are polled, not pushed: they outlive the run whose SSE
   *  stream would have carried them, so there is no stream to listen on once
   *  the turn that started them has ended. */
  private jobPollTimer?: ReturnType<typeof setInterval>;
  /** Jobs already announced in the transcript, so a finish is reported once. */
  private readonly announcedJobs = new Set<string>();
  private lastRunningJobs = 0;
  private transcriptSelection = "";

  private setTranscriptSelection(text: string): void {
    this.transcriptSelection = text;
    void vscode.commands.executeCommand("setContext", "clawagents:hasTranscriptSelection", Boolean(text));
  }

  async copyTranscriptSelection(context?: unknown): Promise<void> {
    // Context-menu arguments snapshot the selection before the native menu
    // takes focus away from the webview. Keyboard copies use the latest selection.
    const selected = (context as { clawagentsSelectionText?: unknown } | undefined)?.clawagentsSelectionText;
    const text = typeof selected === "string" && selected.length <= 1_000_000
      ? selected : this.transcriptSelection;
    if (!text) return;
    try {
      await vscode.env.clipboard.writeText(text);
    } catch {
      void vscode.window.showErrorMessage("Could not copy selected chat text. Please try again.");
    }
  }
  /** Serialize settings saves — concurrent autosaves + live /providers probes
   *  stampeded the sidecar (root cause of ETIMEDOUT / EADDRNOTAVAIL). */
  private readonly localGemma: LocalGemmaManager;
  private gemmaSetupInFlight?: Promise<void>;
  private saveSettingsChain: Promise<void> = Promise.resolve();
  /** Preserve UI order when provider/model/effort changes arrive in a burst. */
  private chatRouteSaveChain: Promise<void> = Promise.resolve();
  /** Webview persistence messages can overlap with thread selection. Keep
   *  workspace-state writes ordered so an older draft cannot land last. */
  private persistStateChain: Promise<void> = Promise.resolve();
  /** Debounced auto-open of agent-edited files (avoid focus thrash). */
  private readonly autoOpen = new AutoOpenScheduler(
    (filePath) => {
      void this.openPath(filePath, undefined, { quiet: true });
    },
    (message) => this.sidecar.output.appendLine(message),
  );

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly sidecar: SidecarManager,
    private readonly config: ExtensionConfig,
  ) {
    this.localGemma = new LocalGemmaManager(
      path.join(context.globalStorageUri.fsPath, "gemma-local"),
      path.join(context.extensionPath, "python", "local_gemma.py"),
      line => this.sidecar.output.appendLine(`[Gemma] ${line}`),
      state => this.post({ type: "gemma_local_status", ...state }),
    );
    hostDictation.configure(context.extensionPath, context.globalState);
    this.gateway = new GatewayClient(() => this.sidecar.current);
    this.humanTiming = new HumanTimingMonitor(
      context.workspaceState,
      () => this.chatId,
      (message) => this.sidecar.output.appendLine(`[Human timing] ${message}`),
    );
    this.mode = this.config.defaultMode;
    // Chats live under the workspace's .clawagents dir, so the pointer to
    // the active chat must be workspace-scoped too.
    const saved = context.workspaceState.get<PersistedState>(STATE_KEY);
    const cavemanMigrated = Boolean(
      context.workspaceState.get<boolean>("clawagents.migratedCavemanDefaultOn"),
    );
    if (saved) {
      this.mode = saved.mode || this.mode;
      this.chatId = saved.chatId;
      if (saved.drafts && typeof saved.drafts === "object") {
        for (const [chatId, draft] of Object.entries(saved.drafts)) {
          if (chatId && chatId.length <= 128 && typeof draft === "string" && draft) {
            this.drafts[chatId] = draft;
          }
        }
      }
      // Migrate the former single-draft state into its owning conversation.
      if (saved.draft && this.drafts[saved.chatId || ""] === undefined) {
        this.drafts[saved.chatId || ""] = saved.draft;
      }
      if (saved.autoApprove) {
        this.autoApprove = { ...DEFAULT_AUTO_APPROVE, ...saved.autoApprove };
      }
      if (saved.interaction === "interactive" || saved.interaction === "auto") {
        this.interaction = saved.interaction;
      }
      if (typeof saved.goal === "boolean") {
        this.goalMode = saved.goal;
      }
    }
    // Default caveman ON. One-time migrate so prior persisted `false` flips up;
    // after that, the user's toggle is respected.
    if (!cavemanMigrated) {
      this.caveman = true;
      void context.workspaceState.update("clawagents.migratedCavemanDefaultOn", true);
    } else if (saved && typeof saved.caveman === "boolean") {
      this.caveman = saved.caveman;
    }
    // Plan is always interactive.
    if (this.mode === "read_only") {
      this.interaction = "interactive";
    }
  }

  private draftForChat(chatId = this.chatId): string {
    return this.drafts[chatId || ""] || "";
  }

  private rememberDraft(chatId: string | undefined, draft: string): void {
    if (draft) {
      this.drafts[chatId || ""] = draft;
    } else {
      delete this.drafts[chatId || ""];
    }
  }

  private persistState(): PersistedState {
    return {
      draft: this.draftForChat(),
      drafts: { ...this.drafts },
      mode: this.mode,
      chatId: this.chatId,
      autoApprove: this.autoApprove,
      interaction: this.interaction,
      caveman: this.caveman,
      goal: this.goalMode,
    };
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;
    this.humanTiming.setViewFocused(false);
    this.humanTiming.listen();
    this.setTranscriptSelection("");
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(path.join(this.context.extensionPath, "webview", "dist")),
        vscode.Uri.file(path.join(this.context.extensionPath, "media")),
      ],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseWebviewToHost(raw);
      if (!msg) {
        this.post({ type: "error", message: "Rejected an invalid webview request." });
        return;
      }
      // Not every message case has its own try/catch; without this a throw
      // becomes an unhandled rejection and the webview waits on no reply.
      this.handleMessage(msg).catch((err: unknown) => {
        this.post({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
    });
    webviewView.onDidChangeVisibility(() => {
      if (this.view === webviewView && !webviewView.visible) {
        this.humanTiming.setViewFocused(false);
        this.setTranscriptSelection("");
        this.post({ type: "view_hidden" } as HostToWebview);
      }
    });
  }

  post(msg: HostToWebview): void {
    // Streamed tokens are coalesced (see DeltaBatcher); everything else goes
    // straight through, after any text that preceded it.
    (this.deltaBatcher ??= new DeltaBatcher((out) => {
      void this.view?.webview.postMessage(out);
    })).post(msg);
  }

  /** Lazily created so objects built without the constructor still post. */
  private deltaBatcher: DeltaBatcher | undefined;

  /** Push Graphify companion status into the webview Settings panel. */
  postGraphifyStatus(data: Record<string, unknown>): void {
    this.post({ type: "graphify_status", data });
  }

  /** Enable the persisted sidecar setting after a graph is successfully built. */
  async offerEnableGraphifyMcp(status: GraphifyStatus): Promise<void> {
    if (!status.ready) {
      return;
    }
    await this.sidecar.ensureStarted();
    const settings = await this.gateway.getSettings();
    if (settings.graphify === true) {
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      "Graphify graph is ready. Enable its MCP tools for new ClawAgents chats?",
      "Enable",
      "Not now",
    );
    if (choice !== "Enable") {
      return;
    }
    const updated = await this.gateway.putSettings({ graphify: true });
    await this.config.storeRuntimeTrust(updated);
  }

  private async useGraphifySource(graphPath: string): Promise<void> {
    await this.sidecar.ensureStarted();
    const external = isExternalGraphPath(graphPath);
    let trust = false;
    if (external) {
      const choice = await vscode.window.showWarningMessage(
        "This Graphify graph is outside the workspace. Its contents may be returned to the agent. Trust this exact graph for this workspace?",
        { modal: true },
        "Trust graph",
        "Cancel",
      );
      if (choice !== "Trust graph") {
        return;
      }
      trust = true;
    }
    const updated = await this.gateway.putSettings({
      graphify_corpus: "path",
      graphify_graph_path: graphPath,
      trust_graphify_external_path: trust,
    });
    await this.config.storeRuntimeTrust(updated);
  }

  private async handleGraphifyAction(
    action:
      | "status"
      | "extract_code"
      | "extract_full"
      | "update"
      | "adopt_upstream"
      | "choose_graph"
      | "merge_graphs"
      | "ensure"
      | "open_folder",
  ): Promise<void> {
    // Same interpreter as the sidecar (managed venv), not base pythonPath.
    const python = await this.sidecar.resolvePythonRuntime();
    const out = this.sidecar.output;
    let graphStatus: GraphifyStatus | undefined;
    try {
      if (action === "ensure") {
        await ensureCompanions(out, { force: true, python });
      } else if (action === "extract_code") {
        graphStatus = await runGraphifyMode(python, "extract_code", out);
      } else if (action === "extract_full") {
        graphStatus = await runGraphifyMode(python, "extract_full", out);
      } else if (action === "update") {
        graphStatus = await runGraphifyMode(python, "update", out);
      } else if (action === "adopt_upstream") {
        graphStatus = await adoptUpstreamGraph(python, out);
      } else if (action === "choose_graph") {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          filters: { "Graphify graph": ["json"] },
          title: "Choose graph.json for ClawAgents",
        });
        if (picked?.[0]) {
          await this.useGraphifySource(picked[0].fsPath);
        }
      } else if (action === "merge_graphs") {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: true,
          filters: { "Graphify graphs": ["json"] },
          title: "Select two or more graph.json files to merge",
        });
        if (picked && picked.length >= 2) {
          const merged = await mergeGraphifyGraphs(python, picked.map((item) => item.fsPath), out);
          if (merged) {
            await this.useGraphifySource(merged);
          }
        } else if (picked) {
          void vscode.window.showWarningMessage("Select at least two graph.json files to merge.");
        }
      } else if (action === "open_folder") {
        await openGraphifyFolder();
      }
      if (graphStatus) {
        await this.offerEnableGraphifyMcp(graphStatus);
      }
      // Prefer sidecar status when running; fall back to host filesystem probe.
      try {
        const remote = await this.gateway.getGraphifyStatus();
        this.postGraphifyStatus(remote as Record<string, unknown>);
      } catch {
        this.postGraphifyStatus(getGraphifyStatus(python) as unknown as Record<string, unknown>);
      }
    } catch (err) {
      this.post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private rememberTimedFile(chatId: string, file: string): void {
    if (!this.humanTiming.enabled) return;
    const root = workspaceRoot();
    if (!root) return;
    const resolved = path.resolve(root, file);
    const relative = path.relative(root, resolved);
    if (relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
      this.humanTiming.rememberFile(chatId, resolved);
    }
  }

  private async postChatRestore(
    chatId: string,
    chat: Record<string, unknown>,
    draft?: string,
    chatTitle?: string,
    restoreReason?: "fork",
  ): Promise<void> {
    let pinned: Awaited<ReturnType<GatewayClient["getPinnedContext"]>> | undefined;
    try {
      pinned = await this.gateway.getPinnedContext(chatId);
    } catch {
      /* older or temporarily unavailable sidecar: show an empty local value */
    }
    // Resolving add-on context adds an async boundary. Preserve the existing
    // navigation guarantee: an older selection must not restore over a newer one.
    if (this.chatId !== chatId) return;
    const modelRoute = modelRouteFromChat(chat);
    if (modelRoute) this.modelRoutes.set(chatId, modelRoute);
    this.pageGeneration = (this.pageGeneration ?? 0) + 1;
    this.pendingPage = undefined;
    this.pendingJump = undefined;
    const events = (chat.events as Array<Record<string, unknown>>) || [];
    this.eventsOffset = Number(chat.events_offset ?? 0) || 0;
    this.eventsHasMore = Boolean(chat.events_has_more);
    const title =
      (typeof chatTitle === "string" && chatTitle.trim()) ||
      (typeof chat.title === "string" ? chat.title : undefined);
    const items = eventsToItems(events, this.eventsOffset);
    for (const item of items as Array<{ kind: string; path?: string }>) {
      if (item.kind === "file" && item.path) this.rememberTimedFile(chatId, item.path);
    }
    this.humanTiming.refreshFile();
    const lastDone = [...events].reverse().find((event) => event.kind === "done");
    const savedUsage = lastDone?.usage;
    const mappedUsage = savedUsage && typeof savedUsage === "object"
      ? mapAgentEvent("usage", savedUsage as Record<string, unknown>)
      : null;
    const isBusy = this.runs.isActive(chatId) || Boolean(chat.running);
    this.post({
      type: "restore",
      usage: !isBusy && mappedUsage?.type === "usage" ? mappedUsage : undefined,
      timing: chat.timing as ConversationTiming | undefined,
      items,
      draft: draft ?? this.draftForChat(chatId),
      mode: (chat.mode as AgentMode) || this.mode,
      chatId,
      chatTitle: title,
      restoreReason,
      autoApprove: this.autoApprove,
      interaction: this.interaction,
      caveman: this.caveman,
      goal: this.goalMode,
      busy: this.runs.isActive(chatId) || Boolean(chat.running),
      sessionCostUsd: sessionCostFromChat(chat),
      pageGeneration: this.pageGeneration,
      eventsOffset: this.eventsOffset,
      eventsTotal: Number(chat.events_total ?? events.length) || events.length,
      eventsHasMore: this.eventsHasMore,
      modelRoute,
    });
    this.post({
      type: "pinned",
      text: pinned?.text ?? "",
      allConversations: Boolean(pinned?.all_conversations),
      chatId,
    });
    // Navigation previews are much smaller than the transcript, so load them
    // separately rather than defeating the transcript's pagination cap.
    void this.postQueryIndex(chatId);
  }

  private async postQueryIndex(chatId: string): Promise<void> {
    try {
      const result = await this.gateway.getChatQueryIndex(chatId);
      if (this.chatId !== chatId) return;
      const entries: QueryIndexEntry[] = result.entries
        .filter((entry) => Number.isInteger(entry.event_index) && entry.event_index >= 0)
        .map((entry) => ({
          eventIndex: entry.event_index,
          text: entry.text,
          timestamp: entry.ts == null ? undefined : String(entry.ts),
        }));
      this.post({ type: "query_index", chatId, entries });
    } catch {
      // The transcript remains usable if an older sidecar has not yet exposed
      // the optional index endpoint.
    }
  }

  private rememberLiveRunEvent(chatId: string, event: HostToWebview): void {
    const events = this.liveRunEvents.get(chatId);
    if (!events) return;
    // Blocking prompts have their own durable buffer and attention badge.
    if (
      event.type === "permission_required" ||
      event.type === "ask_user_required" ||
      event.type === "plan_approval_required"
    ) {
      return;
    }
    const last = events[events.length - 1];
    if (last?.type === "assistant_delta" && event.type === "assistant_delta") {
      events[events.length - 1] = { ...last, delta: last.delta + event.delta };
      return;
    }
    if (event.type === "assistant_reset") {
      // The coalesced partial answer is void. Dropping it here means a
      // replay after switching conversations never shows the stale text.
      if (last?.type === "assistant_delta") {
        events.pop();
      }
      return;
    }
    events.push(event);
  }

  private parentChatIdForSideChat(sideChatId: string): string | undefined {
    for (const [parentChatId, id] of this.sideChats) {
      if (id === sideChatId) return parentChatId;
    }
    return undefined;
  }

  private flushPendingInteractions(...chatIds: Array<string | undefined>): void {
    const seen = new Set<string>();
    for (const chatId of chatIds) {
      if (!chatId || seen.has(chatId)) continue;
      seen.add(chatId);
      const pending = this.pendingInteractions.get(chatId);
      if (!pending?.length) continue;
      for (const ev of pending) this.post(ev);
      this.pendingInteractions.delete(chatId);
    }
  }

  /** Replay the active turn after persisted history has replaced the webview.
   *  User/final messages already present on disk are not emitted twice. */
  private replayLiveRun(chatId: string, chat: Record<string, unknown>): void {
    const buffered = this.liveRunEvents.get(chatId);
    if (!buffered?.length) return;
    const persisted = (chat.events as Array<Record<string, unknown>>) || [];

    let lastPersistedUser: string | undefined;
    let lastPersistedAssistant: string | undefined;
    for (let index = persisted.length - 1; index >= 0; index -= 1) {
      const event = persisted[index];
      if (lastPersistedAssistant === undefined && event.kind === "assistant") {
        lastPersistedAssistant = String(event.text || "");
      }
      if (lastPersistedUser === undefined && event.kind === "user") {
        lastPersistedUser = String(event.text || "");
      }
      if (lastPersistedUser !== undefined && lastPersistedAssistant !== undefined) break;
    }

    // The canonical assistant message is appended to disk before it is emitted.
    // If it is already present, the persisted restore is the complete answer.
    for (let index = buffered.length - 1; index >= 0; index -= 1) {
      const event = buffered[index];
      if (event.type === "assistant_message") {
        if (event.text === lastPersistedAssistant) return;
        break;
      }
    }

    for (const event of buffered) {
      if (event.type === "user_echo" && event.text === lastPersistedUser) continue;
      this.post(event);
    }
  }

  /** Poll a sidecar turn that survived an SSE disconnect or webview reload. */
  private watchDetachedChatRun(chatId: string): void {
    if (!chatId || this.detachedChatPollers.has(chatId) || this.runs.isActive(chatId)) {
      return;
    }
    this.detachedChatPollers.add(chatId);
    this.post({ type: "thread_run_state", chatId, running: true });
    let lastRevision: string | undefined;
    let failures = 0;
    const schedule = (delayMs: number): void => {
      this.detachedPollTimers.set(
        chatId,
        setTimeout(() => {
          this.detachedPollTimers.delete(chatId);
          void poll();
        }, delayMs),
      );
    };
    const poll = async (): Promise<void> => {
      if (this.disposed) {
        this.detachedChatPollers.delete(chatId);
        return;
      }
      try {
        if (this.runs.isActive(chatId)) {
          this.detachedChatPollers.delete(chatId);
          return;
        }
        const meta = await this.gateway.getChatMeta(chatId);
        const revision = typeof meta.events_revision === "string" ? meta.events_revision : undefined;
        let stillRunning = Boolean(meta.running);
        // Poll background chats without transferring transcript contents. A
        // missing revision means an older bridge, so refresh visible chats.
        if (this.chatId === chatId && (!stillRunning || !revision || revision !== lastRevision)) {
          const chat = await this.gateway.getChat(chatId, { tail: 400 });
          stillRunning = Boolean(chat.running);
          if (this.chatId === chatId && !this.runs.isActive(chatId)) {
            await this.postChatRestore(chatId, chat);
            lastRevision = revision;
          }
        }
        failures = 0;
        if (stillRunning) {
          schedule(DETACHED_POLL_INTERVAL_MS);
          return;
        }
        this.detachedChatPollers.delete(chatId);
        this.post({ type: "thread_run_state", chatId, running: false });
        // This run counted as busy; a restart deferred for it can go now.
        await this.applyPendingSidecarSettings();
        await this.refreshChats();
        this.drainQueueIfIdle(chatId);
      } catch (err) {
        // One slow or dropped poll says nothing about the turn: the sidecar
        // may just be busy. Declaring it finished here showed a running turn
        // as idle, let the user start a second turn on the same conversation,
        // and stranded its queue. Keep polling with backoff; stop only when
        // the chat is confirmed gone or the sidecar stays unreachable.
        failures += 1;
        const delay = detachedPollRetryDelay(failures, isChatNotFoundError(err, chatId));
        if (delay !== undefined) {
          schedule(delay);
          return;
        }
        this.detachedChatPollers.delete(chatId);
        this.post({ type: "thread_run_state", chatId, running: false });
        // The run is over as far as this host can tell; don't leave queued
        // turns waiting on a poller that has stopped.
        await this.applyPendingSidecarSettings().catch(() => undefined);
        this.drainQueueIfIdle(chatId);
      }
    };
    schedule(1000);
  }

  private async loadOlderChatEvents(request: Extract<WebviewToHost, { type: "load_older_chat" }>): Promise<void> {
    const chatId = this.chatId;
    const before = this.eventsOffset;
    const pageGeneration = this.pageGeneration;
    if (!chatId || !this.eventsHasMore || before <= 0 || this.pendingPage || this.pendingJump ||
        (request.chatId !== undefined && request.chatId !== chatId) ||
        (request.before !== undefined && request.before !== before) ||
        (request.pageGeneration !== undefined && request.pageGeneration !== pageGeneration)) return;
    const token = this.pendingPage = Symbol();
    const current = () => this.pendingPage === token && this.chatId === chatId &&
      this.pageGeneration === pageGeneration && this.eventsOffset === before;
    try {
      const chat = await this.gateway.getChat(chatId, { before, tail: 400 });
      if (!current()) return;
      const events = (chat.events as Array<Record<string, unknown>>) || [];
      const offset = Number(chat.events_offset ?? 0);
      if (offset + events.length !== before) {
        await this.restoreCurrentChat();
        return;
      }
      this.eventsOffset = offset;
      this.eventsHasMore = Boolean(chat.events_has_more);
      this.post({
        type: "prepend_items", chatId, pageGeneration, before,
        items: eventsToItems(events, offset),
        eventsOffset: offset,
        eventsTotal: Number(chat.events_total ?? 0) || undefined,
        eventsHasMore: this.eventsHasMore,
      });
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (this.pendingPage === token) this.pendingPage = undefined;
    }
  }

  private async jumpToQuery(eventIndex: number): Promise<void> {
    if (!this.chatId) return;
    const chatId = this.chatId;
    this.pendingPage = undefined;
    const token = this.pendingJump = Symbol();
    try {
      const chat = await this.gateway.getChat(chatId, { around: eventIndex, tail: 240 });
      if (this.chatId !== chatId || token !== this.pendingJump) return;
      const events = (chat.events as Array<Record<string, unknown>>) || [];
      this.eventsOffset = Number(chat.events_offset ?? 0) || 0;
      this.eventsHasMore = Boolean(chat.events_has_more);
      this.pageGeneration = (this.pageGeneration ?? 0) + 1;
      this.post({
        type: "jump_to_query", chatId, pageGeneration: this.pageGeneration,
        targetEventIndex: eventIndex,
        items: eventsToItems(events, this.eventsOffset),
        eventsOffset: this.eventsOffset,
        eventsTotal: Number(chat.events_total ?? 0) || undefined,
        eventsHasMore: this.eventsHasMore,
      });
    } catch (error) {
      if (this.pendingJump === token) throw error;
    } finally {
      if (this.pendingJump === token) this.pendingJump = undefined;
    }
  }

  /** A turn is in flight — streaming here, or still running in the sidecar
   *  after its stream dropped. Restarting the sidecar now would kill it. */
  get busy(): boolean {
    return this.runs.hasActiveRuns || (this.detachedChatPollers?.size ?? 0) > 0;
  }

  private currentTurnSettings(): TurnSettings {
    return {
      mode: this.mode,
      autoApprove: { ...this.autoApprove },
      interaction: this.mode === "read_only" ? "interactive" : this.interaction,
      caveman: this.caveman,
      goal: this.goalMode,
    };
  }

  private async resolveRunChatId(
    requestedChatId: string | undefined,
    mode: AgentMode,
  ): Promise<string> {
    if (requestedChatId) {
      return requestedChatId;
    }
    if (this.pendingRunChatPromise) {
      return this.pendingRunChatPromise;
    }

    const pending = (async () => {
      const chat = await this.gateway.createChat(mode);
      const chatId = String(chat.id);
      const modelRoute = modelRouteFromChat(chat);
      if (modelRoute) this.modelRoutes.set(chatId, modelRoute);
      if (!this.chatId) {
        this.attachments.adopt(undefined, chatId);
        this.chatId = chatId;
        await this.persistLocal(this.persistState());
      }
      await this.refreshChats();
      return chatId;
    })();
    this.pendingRunChatPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingRunChatPromise === pending) {
        this.pendingRunChatPromise = undefined;
      }
    }
  }

  async openChat(): Promise<void> {
    // VS Code: Secondary Side Bar (right), same strip as Claude Code / Codex.
    // Cursor: Activity Bar.
    const isCursor = vscode.env.appName.toLowerCase().includes("cursor");
    if (!isCursor) {
      try {
        await vscode.commands.executeCommand("workbench.action.focusAuxiliaryBar");
      } catch {
        /* older hosts */
      }
      try {
        await vscode.commands.executeCommand("clawagents.sidebar.focus");
        return;
      } catch {
        /* fall through */
      }
    }
    for (const id of [
      "clawagents.sidebarActivity.focus",
      "clawagents.sidebar.focus",
    ]) {
      try {
        await vscode.commands.executeCommand(id);
        return;
      } catch {
        /* try next */
      }
    }
  }

  async toggleChat(): Promise<void> {
    const isCursor = vscode.env.appName.toLowerCase().includes("cursor");
    if (isCursor) {
      try {
        await vscode.commands.executeCommand("workbench.action.toggleSidebarVisibility");
      } catch {
        /* ignore */
      }
      await this.openChat();
      return;
    }
    try {
      await vscode.commands.executeCommand("workbench.action.toggleAuxiliaryBar");
      await vscode.commands.executeCommand("clawagents.sidebar.focus");
    } catch {
      await this.openChat();
    }
  }

  async addSelection(text: string): Promise<void> {
    await this.openChat();
    this.post({ type: "prepend", text });
  }

  private async createOrReuseEmptyChat(): Promise<void> {
    const operationStartedAt = Date.now();
    const stageTimings: string[] = [];
    const timed = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
      const startedAt = Date.now();
      try {
        return await operation();
      } finally {
        stageTimings.push(`${label}=${Date.now() - startedAt}ms`);
      }
    };
    const refreshChatsInBackground = (): void => {
      const startedAt = Date.now();
      void this.refreshChats().finally(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= 250) {
          this.sidecar.output.appendLine(
            `[timing] New chat background refreshChats=${elapsed}ms`,
          );
        }
      });
    };
    try {
      await timed("ensureStarted", () => this.sidecar.ensureStarted());
      const startedOn = this.chatId;

      // Once New has selected a genuinely blank conversation, keep using it
      // instead of leaving another empty "New chat" row behind on every click.
      // Preserve its composer draft: drafts are conversation-owned and a New
      // click must not silently discard text typed into the blank conversation.
      if (startedOn) {
        try {
          const current = await timed("getChatMeta", () =>
            this.gateway.getChatMeta(startedOn));
          if (this.chatId !== startedOn) {
            // User selected another conversation while getChat was in flight.
            await this.refreshChats();
            return;
          }
          if (
            Number(current.message_count) === 0 &&
            current.has_ui_events === false
          ) {
            const modelRoute =
              modelRouteFromChat(current) || this.modelRoutes.get(startedOn);
            if (modelRoute) this.modelRoutes.set(startedOn, modelRoute);
            this.eventsOffset = 0;
            this.eventsHasMore = false;
            this.post({
              type: "restore",
              items: [],
              draft: this.draftForChat(startedOn),
              mode: this.mode,
              chatId: startedOn,
              restoreReason: "new_chat",
              autoApprove: this.autoApprove,
              interaction: this.interaction,
              caveman: this.caveman,
              goal: this.goalMode,
              busy: false,
              sessionCostUsd: 0,
              modelRoute,
            });
            const pinned = await this.gateway.getPinnedContext(startedOn).catch(() => undefined);
            this.post({
              type: "pinned",
              text: pinned?.text ?? "",
              allConversations: Boolean(pinned?.all_conversations),
              chatId: startedOn,
            });
            refreshChatsInBackground();
            await timed("persistLocal", () => this.persistLocal(this.persistState()));
            return;
          }
        } catch {
          // A stale workspace pointer should fall through and create a chat,
          // unless the user navigated elsewhere while lookup was in flight.
          if (this.chatId !== startedOn) {
            await this.refreshChats();
            return;
          }
        }
      }

      const chat = await timed("createChat", () => this.gateway.createChat(this.mode));
      if (this.chatId !== startedOn) {
        // User selected another conversation while createChat was in flight.
        await this.refreshChats();
        return;
      }
      const unassignedDraft = startedOn ? "" : this.draftForChat();
      if (!startedOn) {
        this.attachments.adopt(undefined, String(chat.id));
      }
      this.chatId = String(chat.id);
      this.rememberDraft(this.chatId, unassignedDraft);
      this.rememberDraft(undefined, "");
      const modelRoute = modelRouteFromChat(chat);
      if (modelRoute) this.modelRoutes.set(this.chatId, modelRoute);
      this.eventsOffset = 0;
      this.eventsHasMore = false;
      this.post({
        type: "restore",
        items: [],
        draft: unassignedDraft,
        mode: this.mode,
        chatId: this.chatId,
        restoreReason: "new_chat",
        autoApprove: this.autoApprove,
        interaction: this.interaction,
        caveman: this.caveman,
        goal: this.goalMode,
        busy: false,
        sessionCostUsd: 0,
        modelRoute,
      });
      const pinned = await this.gateway.getPinnedContext(this.chatId).catch(() => undefined);
      this.post({
        type: "pinned",
        text: pinned?.text ?? "",
        allConversations: Boolean(pinned?.all_conversations),
        chatId: this.chatId,
      });
      refreshChatsInBackground();
      await timed("persistLocal", () => this.persistLocal(this.persistState()));
    } catch (err) {
      this.post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      const elapsed = Date.now() - operationStartedAt;
      if (elapsed >= 250) {
        this.sidecar.output.appendLine(
          `[timing] New chat total=${elapsed}ms (${stageTimings.join(", ")})`,
        );
      }
    }
  }

  async newChat(): Promise<void> {
    // VS Code commands and webview messages can arrive concurrently. Sharing
    // one promise prevents a burst of clicks from issuing multiple POSTs.
    if (this.newChatPromise) {
      await this.newChatPromise;
      return;
    }
    const pending = this.createOrReuseEmptyChat();
    this.newChatPromise = pending;
    try {
      await pending;
    } finally {
      if (this.newChatPromise === pending) {
        this.newChatPromise = undefined;
      }
    }
  }

  async cancelTask(chatId?: string): Promise<void> {
    const activeIds = this.runs.activeChatIds();
    const targetChatId = chatId || this.chatId || (activeIds.length === 1 ? activeIds[0] : undefined);
    if (!targetChatId) {
      this.post({ type: "cancelled" });
      return;
    }
    // Stop clears user-queued follow-ups, but stranded mid-turn interjects
    // are promoted afterward. Gate stream finally so it cannot drain the
    // queue before promotion lands (or auto-start an unrelated prompt).
    this.runs.beginCancel(targetChatId);
    const hadQueued = this.runs.clearQueue(targetChatId).length;
    if (hadQueued > 0) {
      this.post({ type: "status", message: "Queue cleared", chatId: targetChatId });
    }
    const hadStream = this.runs.abort(targetChatId);
    try {
      const res = await this.gateway.cancel(targetChatId);
      const stranded = (res.stranded_prompts || [])
        .map((p) => String(p).trim())
        .filter(Boolean);
      if (stranded.length) {
        // Dedupe against anything SSE already promoted.
        const seen = new Set(this.runs.queued(targetChatId).map((turn) => turn.text));
        const unique = stranded.filter((p) => !seen.has(p));
        for (const text of unique.reverse()) {
          this.runs.enqueue(targetChatId, {
            text,
            chatId: targetChatId,
            includeContext: this.config.includeContextByDefault,
            modelRoute: this.modelRoutes.get(targetChatId),
          }, true);
        }
        const queueLength = this.runs.queued(targetChatId).length;
        this.post({
          type: "status",
          message: `Queued stranded redirect${queueLength > 1 ? "s" : ""} (${queueLength})`,
          chatId: targetChatId,
        });
      }
    } catch {
      /* ignore */
    } finally {
      this.runs.endCancel(targetChatId);
    }
    if (!hadStream) {
      this.post({ type: "cancelled", chatId: targetChatId });
    }
    // If idle after cancel, start the stranded redirect immediately.
    this.drainQueueIfIdle(targetChatId);
  }

  private pendingSidecarSettings = false;
  private applyingSidecarSettings: Promise<void> | undefined;

  async requestSidecarSettingsRestart(): Promise<void> {
    this.pendingSidecarSettings = true;
    await this.applyPendingSidecarSettings();
  }

  private async applyPendingSidecarSettings(): Promise<void> {
    if (this.applyingSidecarSettings) return this.applyingSidecarSettings;
    if (!this.pendingSidecarSettings || this.busy) return;
    this.pendingSidecarSettings = false;
    this.applyingSidecarSettings = this.restartSidecar().finally(() => {
      this.applyingSidecarSettings = undefined;
    });
    await this.applyingSidecarSettings;
  }

  /**
   * Restart so a saved or cleared credential reaches the sidecar's
   * environment — unless a turn is running, in which case the restart is
   * deferred until it finishes (restarting would SIGTERM the agent mid-tool).
   * Returns the phrase to show the user for what happened.
   */
  private async applyCredentialChange(): Promise<CredentialRestart> {
    if (this.busy) {
      this.pendingSidecarSettings = true;
      return CREDENTIAL_RESTART_DEFERRED;
    }
    this.sidecar.stop();
    await this.sidecar.ensureStarted();
    this.post({ type: "sidecar", state: "running" });
    await this.pushReady();
    return CREDENTIAL_RESTART_DONE;
  }

  /**
   * Restart requested directly by the user. With a turn running this asks
   * first, since the restart ends that turn.
   */
  async restartSidecarInteractive(): Promise<boolean> {
    if (this.busy) {
      const choice = await vscode.window.showWarningMessage(
        "A ClawAgents turn is still running. Restarting the sidecar will stop it.",
        { modal: true },
        "Restart Now",
      );
      if (choice !== "Restart Now") {
        return false;
      }
    }
    await this.restartSidecar();
    return true;
  }

  async restartSidecar(): Promise<void> {
    this.pendingSidecarSettings = false;
    this.post({ type: "sidecar", state: "starting" });
    this.sidecar.stop();
    try {
      await this.sidecar.ensureStarted();
      this.post({ type: "sidecar", state: "running" });
      await this.restoreCurrentChat();
      await this.pushReady();
    } catch (err) {
      this.post({
        type: "sidecar",
        state: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async persistLocal(state: PersistedState): Promise<void> {
    const pending = this.persistStateChain.then(() =>
      this.context.workspaceState.update(STATE_KEY, state),
    );
    this.persistStateChain = pending.catch(() => undefined);
    await pending;
  }

  private latestChatRequest?: symbol;

  private async refreshChats(query?: string, request = Symbol()): Promise<void> {
    this.latestChatRequest = request;
    try {
      const results = await this.gateway.listChats(query) as ChatSummary[];
      if (this.latestChatRequest !== request) return;
      const chats = results.map((chat) => ({
        ...chat,
        running: this.runs.isActive(chat.id) || Boolean(chat.running),
      }));
      for (const chat of chats) {
        const route = modelRouteFromChat(chat);
        if (route) this.modelRoutes.set(chat.id, route);
      }
      this.post({ type: "chats", chats, chatId: this.chatId });
    } catch {
      /* ignore until sidecar up */
    }
  }

  private async promptChatGroupName(currentName?: string): Promise<string | undefined> {
    const validateInput = (value: string): string | undefined => {
      if (!value.trim()) return "Enter a group name.";
      if (value.trim().length > 80) return "Group names must be 80 characters or fewer.";
      return undefined;
    };
    const value = await vscode.window.showInputBox({
      title: currentName === undefined ? "New group" : "Rename group",
      prompt: "Group name",
      value: currentName ?? "",
      validateInput,
    });
    return value === undefined || validateInput(value) ? undefined : value.trim();
  }

  private async refreshChatGroups(): Promise<void> {
    try {
      const groups = (await this.gateway.listChatGroups()) as ChatGroup[];
      this.post({ type: "chat_groups", groups });
    } catch {
      /* ignore until sidecar up */
    }
  }

  private clearCurrentChat(draft = ""): void {
    this.humanTiming.endInput();
    this.humanTiming.pauseReading();
    this.chatId = undefined;
    this.humanTiming.refreshFile();
    this.rememberDraft(undefined, draft);
    this.eventsOffset = 0;
    this.eventsHasMore = false;
    this.post({
      type: "restore",
      items: [],
      draft,
      mode: this.mode,
      chatId: null,
      autoApprove: this.autoApprove,
      interaction: this.interaction,
      caveman: this.caveman,
      goal: this.goalMode,
      busy: false,
      sessionCostUsd: 0,
    });
    this.post({ type: "pinned", text: "", allConversations: false });
    void this.gateway.getPinnedContext().then((pinned) => {
      if (this.chatId) return;
      this.post({
        type: "pinned",
        text: pinned.text ?? "",
        allConversations: Boolean(pinned.all_conversations),
      });
    }).catch(() => undefined);
  }

  /** Run a multi-chat mutation with one list refresh and report partial failure. */
  private async applyChatBatch(
    chatIds: string[],
    failureLabel: string,
    mutation: (chatId: string) => Promise<unknown>,
    clearActive: boolean,
  ): Promise<void> {
    const results = await Promise.allSettled(
      chatIds.map(async (chatId) => {
        await mutation(chatId);
        return chatId;
      }),
    );
    const succeeded = new Set(
      results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []),
    );
    if (clearActive && this.chatId && succeeded.has(this.chatId)) {
      this.clearCurrentChat();
    }
    await this.refreshChats();
    const failed = results.length - succeeded.size;
    if (failed > 0) {
      throw new Error(
        `${failed} of ${results.length} conversation${results.length === 1 ? "" : "s"} could not be ${failureLabel}.`,
      );
    }
  }

  private async bootstrapAfterReady(): Promise<void> {
    try {
      await this.sidecar.ensureStarted();
      this.post({ type: "sidecar", state: "running" });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.post({
        type: "sidecar",
        state: "error",
        detail,
      });
      void vscode.window
        .showErrorMessage(
          `ClawAgents sidecar failed: ${detail.split("\n")[0]}`,
          "Select Python",
          "Show Sidecar Log",
          "Open Settings",
        )
        .then((choice) => {
          if (choice === "Select Python") {
            void vscode.commands.executeCommand("clawagents.selectPythonInterpreter");
          } else if (choice === "Show Sidecar Log") {
            void vscode.commands.executeCommand("workbench.action.output.toggleOutput");
          } else if (choice === "Open Settings") {
            void vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "clawagents.pythonPath",
            );
          }
        });
    }
    await this.restoreCurrentChat();
    await this.pushReady();
    // Re-sync staged attachment chips: the webview loses its local list on
    // reload while the attachments stay staged host-side (and would still send).
    this.postImagesPending();
    this.postFilesPending();
    // A reload must not hide a job that is still running. Conversation-scoped
    // add-on context is sent alongside the restore below.
    await this.refreshJobs();
  }

  private async restoreCurrentChat(): Promise<void> {
    const chatId = this.chatId;
    if (!chatId) return;
    try {
      const wasRunning = this.runs.isActive(chatId);
      let chat = await this.gateway.getChat(chatId, { tail: 400 });
      if (wasRunning && !this.runs.isActive(chatId)) {
        chat = await this.gateway.getChat(chatId, { tail: 400 });
      }
      if (this.chatId === chatId) {
        await this.postChatRestore(chatId, chat);
        if (this.runs.isActive(chatId)) {
          this.replayLiveRun(chatId, chat);
        } else if (Boolean(chat.running)) {
          this.watchDetachedChatRun(chatId);
        }
        this.flushPendingInteractions(chatId, this.sideChats.get(chatId));
        this.post({ type: "chat_attention", chatId, clear: true });
      }
    } catch (error) {
      if (this.chatId === chatId && !this.runs.isActive(chatId) && isChatNotFoundError(error, chatId)) {
        const draft = this.draftForChat(chatId);
        this.modelRoutes.delete(chatId);
        this.clearCurrentChat(draft);
        await this.persistLocal(this.persistState());
        await this.refreshChats();
        this.post({ type: "status", message: "The previous conversation is unavailable in this workspace. Start a new chat; your draft is preserved." });
      }
    }
  }

  private async pushReady(): Promise<void> {
    let health: { model?: string; workspace?: string; provider?: string } | undefined;
    try {
      await this.sidecar.ensureStarted();
      health = await this.gateway.fetchHealth();
    } catch {
      health = undefined;
    }
    let chats: ChatSummary[] = [];
    let chatGroups: ChatGroup[] = [];
    let settings: Record<string, unknown> = {};
    let providers: unknown[] = [];
    let diagnostics: unknown;
    let stats: unknown;
    let mcp: unknown[] = [];
    try {
      chats = (await this.gateway.listChats()) as ChatSummary[];
      for (const chat of chats) {
        const route = modelRouteFromChat(chat);
        if (route) this.modelRoutes.set(chat.id, route);
      }
      settings = await this.gateway.getSettings();
      // Fast start: fetch without live network probes.
      providers = await this.gateway.getProviders({ probe: false });
      diagnostics = await this.gateway.getDiagnostics();
      stats = await this.gateway.getStats();
      mcp = await this.gateway.getMcp();
      await warnUntrustedBaseUrl(settings);
    } catch {
      /* partial — sidecar may still be starting or down */
    }
    try {
      chatGroups = await this.gateway.listChatGroups();
    } catch {
      /* compatibility with a sidecar still restarting onto the new API */
    }
    const keyFlags = await this.config.collectKeyFlags();
    this.post({
      type: "ready",
      workspace: workspaceRoot(),
      // Prefer workspace settings.model — health/config leftovers (e.g. llama3.1)
      // must not win over a healed OpenAI default.
      model:
        String(settings.model || "").trim() ||
        health?.model ||
        this.config.model ||
        "default",
      mode: this.mode,
      interaction: this.interaction,
      caveman: this.caveman,
      goal: this.goalMode,
      ...keyFlags,
      sidecar: this.sidecar.current ? "running" : "stopped",
      chatId: this.chatId,
      chats,
      chatGroups,
      settings,
      providers,
      diagnostics,
      stats,
      mcp,
      includeContextByDefault: this.config.includeContextByDefault,
    });

    // Do not start a live provider probe in the background. An endpoint can
    // legitimately take longer than the local RPC deadline, and it must not
    // compete with (or abort) an active chat. Explicit credential/endpoint
    // checks still perform the live request.
  }

  /** Attach authoritative key flags whenever we push a providers catalog. */
  private async postSettingsWithKeyFlags(
    settings: Record<string, unknown>,
    providers?: unknown[],
    saveOutcome?: "ok" | "cancelled",
    revision?: number,
  ): Promise<void> {
    const keyFlags = await this.config.collectKeyFlags();
    this.post({
      type: "settings",
      settings,
      ...(providers ? { providers } : {}),
      ...(saveOutcome ? { saveOutcome } : {}),
      ...(revision ? { revision } : {}),
      ...keyFlags,
    });
  }

  private async handleMessage(msg: WebviewToHost): Promise<void> {
    if (
      !ADVANCED_RESTORE_FEATURES_AVAILABLE &&
      ADVANCED_RESTORE_MESSAGE_TYPES.has(msg.type)
    ) {
      this.post({
        type: "status",
        message: "Checkpoints, Review, and Rewind are temporarily unavailable.",
      });
      return;
    }
    switch (msg.type) {
      case "transcript_selection":
        this.setTranscriptSelection(msg.text);
        break;
      case "copy_text": {
        try {
          await vscode.env.clipboard.writeText(msg.text);
          this.post({ type: "clipboard_result", requestId: msg.requestId, ok: true });
        } catch {
          this.post({ type: "clipboard_result", requestId: msg.requestId, ok: false });
        }
        break;
      }
      case "ready":
        this.post({ type: "human_timing_enabled", enabled: this.humanTiming.enabled });
        // Show the webview immediately; never block the first paint on a
        // slow/hung Python sidecar (that left the CLAWAGENTS tab spinning).
        this.post({ type: "sidecar", state: "starting" });
        void this.bootstrapAfterReady();
        break;
      case "human_view_focus":
        this.humanTiming.setViewFocused(msg.focused && Boolean(this.view?.visible));
        break;
      case "human_reading":
        if (msg.chatId === this.chatId) {
          if (!msg.active) this.humanTiming.pauseReading();
          else if (this.view?.visible) this.humanTiming.reading(msg.chatId, msg.background);
        }
        break;
      case "human_input":
        if (!msg.active) {
          this.humanTiming.endInput();
        } else if (this.view?.visible && (msg.chatId === this.chatId ||
            (msg.chatId && this.sideChats.get(this.chatId || "") === msg.chatId))) {
          this.humanTiming.input(msg.chatId ?? "");
        }
        break;
      case "set_human_timing":
        this.humanTiming.setEnabled(msg.enabled);
        this.post({ type: "human_timing_enabled", enabled: this.humanTiming.enabled });
        break;
      case "get_human_timing":
        if (this.humanTiming.enabled && msg.chatId === this.chatId) {
          this.post({ type: "human_timing", chatId: msg.chatId, totals: this.humanTiming.timer.snapshot(msg.chatId) });
        }
        break;
      case "send": {
        this.humanTiming.endInput();
        const unassignedInputMs = !msg.chatId && !this.chatId
          ? this.humanTiming.timer.takeUnassignedInput() : 0;
        this.mode = msg.mode;
        if (msg.autoApprove) {
          this.autoApprove = { ...DEFAULT_AUTO_APPROVE, ...msg.autoApprove };
        }
        if (msg.interaction === "interactive" || msg.interaction === "auto") {
          this.interaction = msg.interaction;
        }
        if (typeof msg.caveman === "boolean") {
          this.caveman = msg.caveman;
        }
        if (typeof msg.goal === "boolean") {
          this.goalMode = msg.goal;
        }
        if (this.mode === "read_only") {
          this.interaction = "interactive";
        }
        const turnSettings = this.currentTurnSettings();
        // Drain in-flight settings saves first — sidecar reads disk per turn.
        await this.saveSettingsChain.catch(() => undefined);
        // A direct send takes whatever is staged in the composer on screen.
        // When the webview targets another conversation than the host's
        // current one (a side-chat overlay), hand those attachments to it.
        if (msg.chatId && msg.chatId !== this.chatId && !this.attachments.isEmpty(this.chatId)) {
          this.attachments.adopt(this.chatId, msg.chatId);
          this.postImagesPending();
          this.postFilesPending();
        }
        await this.runTask(
          msg.text,
          msg.includeContext,
          msg.chatId,
          msg.model,
          turnSettings,
          msg.modelRoute,
          unassignedInputMs,
        );
        break;
      }
      case "queue_send": {
        // Prefer mid-turn redirect when a run is active; else queue for next turn.
        const targetChatId = msg.chatId || this.chatId;
        if (!targetChatId) {
          this.post({ type: "status", message: "Start a conversation first." });
          break;
        }
        try {
          const res = await this.gateway.interject(msg.text, targetChatId);
          if (res.ok && (res.applied ?? 0) > 0) {
            this.post({
              type: "status",
              message: "Redirected mid-turn",
              chatId: targetChatId,
            });
            break;
          }
        } catch {
          /* fall through to queue */
        }
        const queuedCount = this.runs.enqueue(targetChatId, {
          text: msg.text,
          chatId: targetChatId,
          includeContext: this.config.includeContextByDefault,
          modelRoute: msg.modelRoute ?? this.modelRoutes.get(targetChatId),
          settings: this.currentTurnSettings(),
        });
        this.post({
          type: "status",
          message: `Queued (${queuedCount})`,
          chatId: targetChatId,
        });
        // If the run finished while interject raced, finally already drained —
        // start the queued turn now so the message is not stranded.
        this.drainQueueIfIdle(targetChatId);
        break;
      }
      case "interject": {
        const targetChatId = msg.chatId || this.chatId;
        if (!targetChatId) {
          this.post({ type: "status", message: "Start a conversation first." });
          break;
        }
        try {
          const res = await this.gateway.interject(msg.text, targetChatId);
          if (res.ok && (res.applied ?? 0) > 0) {
            this.post({
              type: "status",
              message: "Redirected mid-turn",
              chatId: targetChatId,
            });
            break;
          }
          this.runs.enqueue(targetChatId, {
            text: msg.text,
            chatId: targetChatId,
            includeContext: this.config.includeContextByDefault,
            modelRoute: this.modelRoutes.get(targetChatId),
            settings: this.currentTurnSettings(),
          });
          this.post({
            type: "status",
            message: "No active run to redirect — queued for next turn",
            chatId: targetChatId,
          });
          this.drainQueueIfIdle(targetChatId);
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
            chatId: targetChatId,
          });
        }
        break;
      }
      case "cancel":
        await this.cancelTask(msg.chatId || this.chatId);
        break;
      case "list_jobs":
        await this.refreshJobs();
        break;
      case "job_output":
        try {
          const res = await this.gateway.jobOutput(msg.jobId);
          if (res.ok && res.job) this.post({ type: "job_output", job: res.job });
          else this.post({ type: "error", message: res.error ?? "Job not found." });
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "stop_job":
        try {
          const res = await this.gateway.stopJob(msg.jobId);
          if (!res.ok) {
            throw new Error(res.error ?? "The background job could not be stopped.");
          }
          if (res.job?.running) {
            throw new Error("The stop request returned, but the background job is still running.");
          }
          this.post({
            type: "status",
            message: res.job?.cancelled
              ? `Background job stopped: ${res.job.command}`
              : "Background job had already finished",
          });
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        await this.refreshJobs();
        break;
      case "report_job":
        await this.reportJob(msg.jobId);
        break;
      case "load_pinned":
        try {
          const res = await this.gateway.getPinnedContext(this.chatId);
          this.post({
            type: "pinned",
            text: res.text ?? "",
            allConversations: Boolean(res.all_conversations),
            chatId: this.chatId,
          });
        } catch {
          /* sidecar not up yet; the webview keeps its local copy */
        }
        break;
      case "save_pinned":
        try {
          const targetChatId = msg.chatId || this.chatId;
          const res = await this.gateway.setPinnedContext(
            msg.text,
            targetChatId,
            msg.allConversations,
          );
          // Echo the stored value: the sidecar trims and may truncate it.
          this.post({
            type: "pinned",
            text: res.text ?? "",
            allConversations: Boolean(res.all_conversations),
            chatId: targetChatId,
          });
          // Scope changes affect the currently visible conversation even when
          // the save originated just before navigation completed.
          if (this.chatId && this.chatId !== targetChatId) {
            const current = await this.gateway.getPinnedContext(this.chatId);
            this.post({
              type: "pinned",
              text: current.text ?? "",
              allConversations: Boolean(current.all_conversations),
              chatId: this.chatId,
            });
          }
          if (!res.ok && res.error) this.post({ type: "error", message: res.error });
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "permission":
        try {
          await this.gateway.resolvePermission(msg.requestId, msg.decision);
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "ask_user_reply":
        try {
          await this.gateway.resolveAskUser(msg.requestId, {
            answer: msg.answer,
            skip: msg.skip,
          });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "plan_approval":
        try {
          await this.gateway.resolvePlanApproval(
            msg.requestId,
            msg.decision,
            msg.comment,
          );
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "clear":
      case "new_chat":
        await this.newChat();
        break;
      case "deselect_chat":
        this.clearCurrentChat();
        await this.persistLocal(this.persistState());
        break;
      case "fork_chat": {
        const targetId = msg.chatId || this.chatId;
        if (!targetId) {
          await this.newChat();
          break;
        }
        try {
          // A fork is a snapshot of the persisted conversation at this point.
          // Active runs retain their own chat id, so continuing to stream cannot
          // send events into the new branch.
          const res = await this.gateway.forkChat(targetId);
          this.chatId = res.chat_id;
          await this.persistLocal(this.persistState());
          const chat = await this.gateway.getChat(res.chat_id, { tail: 400 });
          const forkTitle =
            (typeof res.chat?.title === "string" && res.chat.title) ||
            (typeof chat.title === "string" ? chat.title : undefined);
          await this.postChatRestore(res.chat_id, chat, "", forkTitle, "fork");
          await this.refreshChats();
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "open_side_chat": {
        const targetId = msg.chatId || this.chatId;
        if (!targetId) {
          this.post({ type: "error", message: "Start a conversation before opening a side chat." });
          break;
        }
        if (this.sideChatOpenings.has(targetId) || this.sideChats.has(targetId)) {
          this.post({ type: "error", message: "This conversation already has a side chat." });
          break;
        }
        this.sideChatOpenings.add(targetId);
        try {
          const res = await this.gateway.forkChat(targetId);
          const chat = await this.gateway.getChat(res.chat_id, { tail: 400 });
          const sideModelRoute = modelRouteFromChat(chat);
          if (sideModelRoute) this.modelRoutes.set(res.chat_id, sideModelRoute);
          const title =
            (typeof res.chat?.title === "string" && res.chat.title) ||
            (typeof chat.title === "string" ? chat.title : undefined);
          this.sideChats.set(targetId, res.chat_id);
          this.sideChatIds.add(res.chat_id);
          this.post({
            type: "side_chat_open",
            parentChatId: targetId,
            chatId: res.chat_id,
            title,
            items: eventsToItems((chat.events as Array<Record<string, unknown>>) || []),
            mode: (chat.mode as AgentMode) || this.mode,
            modelRoute: sideModelRoute,
          });
          await this.refreshChats();
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          this.sideChatOpenings.delete(targetId);
        }
        break;
      }
      case "close_side_chat":
        // Release the overlay slot before cancel/delete so a new side chat
        // can open immediately. The webview already cleared its overlay.
        this.sideChatIds.delete(msg.chatId);
        for (const [parentChatId, sideChatId] of this.sideChats) {
          if (sideChatId === msg.chatId) {
            this.sideChats.delete(parentChatId);
            break;
          }
        }
        try {
          if (this.runs.isActive(msg.chatId) || this.runs.isCancelling(msg.chatId)) {
            await this.cancelTask(msg.chatId);
          }
          await this.gateway.deleteChat(msg.chatId);
          this.humanTiming.forgetChat(msg.chatId);
          this.pendingInteractions.delete(msg.chatId);
          this.attachments.discard(msg.chatId);
          await this.refreshChats();
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "get_conversation_timing": {
        const meta = await this.gateway.getChatMeta(msg.chatId).catch(() => undefined);
        if (meta?.timing) {
          this.post({ type: "conversation_timing", chatId: msg.chatId, timing: meta.timing as ConversationTiming });
        }
        break;
      }
      case "select_chat":
        this.humanTiming.endInput();
        this.humanTiming.pauseReading();
        this.chatId = msg.chatId;
        this.humanTiming.refreshFile();
        await this.persistLocal(this.persistState());
        try {
          const wasRunning = this.runs.isActive(msg.chatId);
          let chat = await this.gateway.getChat(msg.chatId, { tail: 400 });
          // If the run completed while history was loading, fetch once more so
          // the final assistant message wins over a now-expired live snapshot.
          if (wasRunning && !this.runs.isActive(msg.chatId)) {
            chat = await this.gateway.getChat(msg.chatId, { tail: 400 });
          }
          // Selection requests can overlap. A slow response for an older click
          // must not replace the transcript chosen more recently.
          if (this.chatId !== msg.chatId) {
            break;
          }
          await this.postChatRestore(msg.chatId, chat);
          if (this.runs.isActive(msg.chatId)) {
            this.replayLiveRun(msg.chatId, chat);
          } else if (Boolean(chat.running)) {
            this.watchDetachedChatRun(msg.chatId);
          }
          // Flush prompts that arrived while this chat — or its side chat —
          // was in the background. Side-chat runs are keyed by the fork id,
          // but the badge lives on the parent tab the user can actually open.
          this.flushPendingInteractions(msg.chatId, this.sideChats.get(msg.chatId));
          this.post({ type: "chat_attention", chatId: msg.chatId, clear: true });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "set_chat_model_route":
        this.chatRouteSaveChain = this.chatRouteSaveChain
          .catch(() => undefined)
          .then(async () => {
            try {
              const previous = this.modelRoutes.get(msg.chatId);
              const chat = await this.gateway.patchChat(msg.chatId, {
                model_route: msg.modelRoute,
              });
              const modelRoute = modelRouteFromChat(chat) ?? msg.modelRoute;
              this.modelRoutes.set(msg.chatId, modelRoute);
              this.post({ type: "chat_model_route", chatId: msg.chatId, modelRoute });
              if (isVisibleModelRouteChange(previous, modelRoute)) {
                this.post({
                  type: "model_changed",
                  chatId: msg.chatId,
                  text: `Model changed from ${modelRouteNoticeLabel(previous!)} to ${modelRouteNoticeLabel(modelRoute)}.`,
                });
              }
              await this.refreshChats();
            } catch (err) {
              if (isChatNotFoundError(err, msg.chatId)) {
                if (this.chatId === msg.chatId) await this.restoreCurrentChat();
                else await this.refreshChats();
                return;
              }
              this.post({
                type: "error",
                message: err instanceof Error ? err.message : String(err),
                chatId: msg.chatId,
              });
            }
          });
        await this.chatRouteSaveChain;
        break;
      case "load_older_chat":
        try {
          await this.loadOlderChatEvents(msg);
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "load_query_index":
        if (this.chatId) void this.postQueryIndex(this.chatId);
        break;
      case "jump_to_query":
        try {
          await this.jumpToQuery(msg.eventIndex);
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "delete_chat":
      case "delete_chats":
        try {
          const chatIds = msg.type === "delete_chat" ? [msg.chatId] : msg.chatIds;
          await this.applyChatBatch(
            chatIds,
            "deleted",
            async (chatId) => {
              await this.gateway.deleteChat(chatId);
              this.modelRoutes.delete(chatId);
              this.humanTiming.forgetChat(chatId);
              this.attachments.discard(chatId);
            },
            true,
          );
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "rename_chat":
        try {
          await this.gateway.patchChat(msg.chatId, { title: msg.title });
          await this.refreshChats();
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "pin_chat":
      case "pin_chats":
        try {
          const chatIds = msg.type === "pin_chat" ? [msg.chatId] : msg.chatIds;
          await this.applyChatBatch(
            chatIds,
            msg.pinned ? "pinned" : "unpinned",
            (chatId) => this.gateway.patchChat(chatId, { pinned: msg.pinned }),
            false,
          );
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "archive_chat":
      case "archive_chats":
        try {
          const chatIds = msg.type === "archive_chat" ? [msg.chatId] : msg.chatIds;
          await this.applyChatBatch(
            chatIds,
            msg.archived ? "archived" : "unarchived",
            (chatId) => this.gateway.patchChat(chatId, { archived: msg.archived }),
            msg.archived,
          );
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "create_chat_group":
        try {
          const name = await this.promptChatGroupName();
          if (!name) break;
          await this.gateway.createChatGroup(name);
          await this.refreshChatGroups();
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "rename_chat_group":
        try {
          const group = (await this.gateway.listChatGroups()).find((group) => group.id === msg.groupId);
          if (!group) throw new Error("This group no longer exists. Refresh History and try again.");
          const name = await this.promptChatGroupName(group.name);
          if (!name || name === group.name) break;
          await this.gateway.renameChatGroup(msg.groupId, name);
          await this.refreshChatGroups();
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "delete_chat_group":
        try {
          const group = (await this.gateway.listChatGroups()).find((group) => group.id === msg.groupId);
          if (!group) throw new Error("This group no longer exists. Refresh History and try again.");
          const action = "Delete and archive chats";
          const choice = await vscode.window.showWarningMessage(
            `Delete “${group.name}” and archive all of its conversations?`,
            { modal: true },
            action,
          );
          if (choice !== action) break;
          await this.gateway.deleteChatGroup(msg.groupId);
          await Promise.all([this.refreshChatGroups(), this.refreshChats()]);
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "reorder_chat_groups":
        try {
          await this.gateway.reorderChatGroups(msg.groupIds);
          await this.refreshChatGroups();
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "move_chats_to_group":
        try {
          await this.applyChatBatch(
            msg.chatIds,
            "moved",
            (chatId) => this.gateway.patchChat(chatId, { group_id: msg.groupId }),
            false,
          );
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "search_chats": {
        // Establish ordering before startup, which can itself resolve out of order.
        const request = this.latestChatRequest = Symbol();
        try {
          await this.sidecar.ensureStarted();
          if (this.latestChatRequest !== request) return;
          await this.refreshChats(msg.query.trim() || undefined, request);
        } catch (err) {
          if (this.latestChatRequest !== request) return;
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "regenerate": {
        const chatId = msg.chatId ?? this.chatId;
        if (!chatId || this.chatId !== chatId) break;
        const pending = this.pendingRetries ??= new Set<string>();
        if (pending.has(chatId)) break;
        if (this.runs.isActive(chatId) || this.runs.isCancelling(chatId)) {
          this.post({ type: "status", message: "Stop the current run before regenerating.", chatId });
          break;
        }
        const settings = this.currentTurnSettings();
        const route = this.modelRoutes.get(chatId);
        pending.add(chatId);
        try {
          const res = await this.gateway.regenerate(chatId);
          if (this.chatId !== chatId) break;
          if (!res.ok || res.chat_id !== chatId || !res.revision || !res.task?.trim()) {
            throw new Error("Could not identify the previous turn. Reload the chat and try again.");
          }
          await this.runTask(res.task, false, chatId, undefined, settings, route,
            0, { images: [], files: [] }, res.revision);
        } catch (err) {
          this.post({ type: "error", chatId, message: err instanceof Error ? err.message : String(err) });
        } finally {
          pending.delete(chatId);
        }
        break;
      }
      case "set_mode":
        this.mode = msg.mode;
        if (this.mode === "read_only") {
          this.interaction = "interactive";
        }
        break;
      case "set_interaction":
        this.interaction =
          this.mode === "read_only" ? "interactive" : msg.interaction;
        break;
      case "set_goal":
        this.goalMode = Boolean(msg.goal);
        if (this.goalMode) {
          this.mode = "auto";
          void this.gateway.resumeActiveGoal().catch(() => undefined);
        } else {
          // Pause disk-backed goal immediately so Act/Plan cannot inherit it.
          void this.gateway.pauseActiveGoal().catch(() => undefined);
        }
        await this.persistLocal(this.persistState());
        break;
      case "insert_context":
        await this.insertContext(msg.kind);
        break;
      case "attach_uris":
        await this.attachUris(msg.uris);
        break;
      case "attach_local_files":
        try {
          await this.attachLocalFiles(msg.files);
        } finally {
          if (typeof msg.requestId === "string" && msg.requestId.length <= 100) {
            this.post({ type: "attachment_staged", requestId: msg.requestId });
          }
        }
        break;
      case "pick_attach_files": {
        const uris = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: true,
          openLabel: "Attach",
          title: "Attach files to chat",
          defaultUri: workspaceRoot()
            ? vscode.Uri.file(workspaceRoot()!)
            : undefined,
        });
        if (uris?.length) {
          await this.attachUris(uris.map((u) => u.toString()), true);
        }
        break;
      }
      case "remove_image":
        this.pendingImages = this.pendingImages.filter((i) => i.id !== msg.id);
        this.postImagesPending();
        break;
      case "clear_images":
        this.pendingImages = [];
        this.postImagesPending();
        break;
      case "remove_file":
        this.pendingFiles = this.pendingFiles.filter((f) => f.id !== msg.id);
        this.postFilesPending();
        break;
      case "clear_files":
        this.pendingFiles = [];
        this.postFilesPending();
        break;
      case "open_file":
        await this.openPath(msg.path, msg.line);
        break;
      case "diff_snapshot":
        await this.diffSnapshot(msg.path, msg.snapshotId, msg.snapshotRel);
        break;
      case "restore_snapshot":
        try {
          const res = await this.gateway.restoreSnapshot(msg.snapshotId, msg.rel);
          this.post({
            type: "status",
            message: `Restored ${res.restored || msg.rel}`,
          });
          if (res.restored) {
            await this.openPath(res.restored);
          }
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "restore_checkpoint":
        try {
          const res = await this.gateway.restoreCheckpoint(
            msg.sha,
            msg.mode,
            this.chatId,
          );
          this.post({
            type: "status",
            message: res.ok
              ? `Restored checkpoint ${msg.sha.slice(0, 12)} (${msg.mode})`
              : `Restore failed: ${String(res.error || "unknown")}`,
          });
          if (res.ok && (msg.mode === "conversation" || msg.mode === "both") && this.chatId) {
            // Carry draft through: restore overwrites it.
            const chat = await this.gateway.getChat(this.chatId, { tail: 400 });
            await this.postChatRestore(this.chatId, chat);
          }
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "compact_chat":
        try {
          if (!this.chatId) {
            throw new Error("No active chat");
          }
          // Immediate ack so the Compact chip doesn't look dead while the
          // sidecar (possibly) waits on an LLM summary.
          this.post({ type: "compact_progress", phase: "start" });
          this.post({
            type: "status",
            message: "Compacting session…",
          });
          const res = await this.gateway.compactChat(this.chatId);
          const compacted = Boolean(res.compacted);
          this.post({
            type: "status",
            message: compacted
              ? `Compacted ${String(res.before)} → ${String(res.after)} messages` +
                (res.est_tokens_before != null && res.est_tokens_after != null
                  ? ` (~${String(res.est_tokens_before)} → ~${String(res.est_tokens_after)} tokens)`
                  : "")
              : `Compact skipped: ${String(res.reason || "")}`,
          });
          this.post({
            type: "compact_progress",
            phase: compacted ? "end" : "dropped",
          });
          if (compacted || res.meter_reset) {
            // Context % is last LLM prompt size — reset so Compact isn't stuck at 100%.
            this.post({
              type: "usage",
              promptTokens: 0,
              completionTokens: 0,
              totalTokens: 0,
              lastInputTokens: Number(res.est_tokens_after) || 0,
            });
          }
        } catch (err) {
          this.post({ type: "compact_progress", phase: "failed" });
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "unlock_chat":
        try {
          if (!this.chatId) {
            this.post({
              type: "status",
              message: "🔓 Tool execution unlocked — ready for your next message.",
            });
            break;
          }
          const res = await this.gateway.unlockChat(this.chatId);
          this.post({
            type: "status",
            message:
              typeof res.message === "string" && res.message
                ? res.message
                : "🔓 Tool execution unlocked for this session — tool budget, loop counters, and invariant gates reset.",
          });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "list_checkpoints":
        try {
          const rows = await this.gateway.listCheckpoints(20);
          this.post({
            type: "checkpoints",
            checkpoints: rows,
            open: msg.open !== false,
          });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "list_hunks":
        try {
          const res = await this.gateway.listHunks();
          this.post({
            type: "hunks",
            hunks: res.hunks || [],
            open: msg.open !== false,
          });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "accept_hunk":
        try {
          await this.gateway.acceptHunk(msg.hunkId, msg.path);
          const res = await this.gateway.listHunks();
          this.post({ type: "hunks", hunks: res.hunks || [], open: true });
          this.post({ type: "status", message: "Hunk accepted" });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "reject_hunk":
        try {
          await this.gateway.rejectHunk(msg.hunkId);
          const res = await this.gateway.listHunks();
          this.post({ type: "hunks", hunks: res.hunks || [], open: true });
          this.post({ type: "status", message: "Hunk rejected" });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "list_rewind":
        try {
          const res = await this.gateway.listRewindSnapshots();
          this.post({
            type: "rewind",
            snapshots: res.snapshots || [],
            open: msg.open !== false,
          });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "rewind_to":
        try {
          const result = await this.gateway.rewindToPrompt(msg.promptIndex, this.chatId);
          const res = await this.gateway.listRewindSnapshots();
          this.post({ type: "rewind", snapshots: res.snapshots || [], open: true });
          const trunc = result.conversation_truncated as
            | { ok?: boolean; error?: string }
            | undefined;
          if (result.ok === false) {
            this.post({
              type: "error",
              message: `Rewind failed: ${String(result.error || result.reason || "unknown")}`,
            });
          } else {
            this.post({
              type: "status",
              message:
                trunc && trunc.ok === false
                  ? `Rewound files to prompt ${msg.promptIndex} (conversation truncate failed)`
                  : `Rewound to prompt ${msg.promptIndex}`,
            });
            if (this.chatId && trunc && trunc.ok !== false) {
              try {
                await this.pushReady();
              } catch {
                /* ignore refresh errors */
              }
            }
          }
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "setup_local_gemma":
        await this.setupLocalGemma();
        break;
      case "stop_local_gemma":
        this.stopLocalGemma();
        break;
      case "restart_sidecar":
        await this.restartSidecarInteractive();
        break;
      case "select_python":
        await vscode.commands.executeCommand("clawagents.selectPythonInterpreter");
        break;
      case "install_python_deps":
        await vscode.commands.executeCommand("clawagents.installPythonDeps");
        break;
      case "load_settings":
        this.post({ type: "gemma_local_status", ...this.localGemma.status });
        try {
          await this.sidecar.ensureStarted();
          const settings = await this.gateway.getSettings();
          // Opening Settings must never make network I/O compete with a chat.
          // Explicit credential and endpoint checks are the live-probe path.
          const providers = await this.gateway.getProviders({ probe: false });
          await this.postSettingsWithKeyFlags(settings, providers);
          const skills = await this.gateway.getSkills();
          this.post({ type: "skills_preview", ...skills });
        } catch (err) {
          if (isSidecarTransportError(err) && !this.busy) {
            this.sidecar.invalidate("load_settings transport failure");
          }
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "load_skills":
        try {
          const skills = await this.gateway.getSkills();
          this.post({ type: "skills_preview", ...skills });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "save_settings": {
        // Queue saves — never run overlapping putSettings + catalog refresh.
        this.saveSettingsChain = this.saveSettingsChain
          .catch(() => undefined)
          .then(async () => {
        try {
          await this.sidecar.ensureStarted();
          const incoming = { ...(msg.settings || {}) } as Record<string, unknown>;
          let previous: Record<string, unknown> = {};
          try {
            previous = (await this.gateway.getSettings()) as Record<string, unknown>;
          } catch (err) {
            if (isSidecarTransportError(err)) {
              this.sidecar.invalidate("getSettings during save");
              await this.sidecar.ensureStarted();
              previous = (await this.gateway.getSettings()) as Record<string, unknown>;
            } else {
              previous = {};
            }
          }
          const baseUrlProvided = Object.prototype.hasOwnProperty.call(incoming, "base_url");
          const baseUrl =
            typeof incoming.base_url === "string" ? incoming.base_url.trim() : "";
          const prevBaseUrl =
            typeof previous.base_url === "string" ? previous.base_url.trim() : "";
          // Bedrock / OpenAI-compatible: normalize pasted URLs. Also drops a
          // leftover Mantle host when Provider is OpenAI/Anthropic/Gemini so a
          // stale bedrock_mode=mantle cannot force provider back to Bedrock.
          const { reconcileProviderGatewaySettings } = await import(
            "./bedrockGateway"
          );
          reconcileProviderGatewaySettings(incoming, previous);
          const normalizedBase = baseUrlProvided
            ? typeof incoming.base_url === "string"
              ? incoming.base_url.trim()
              : baseUrl
            : prevBaseUrl;
          const baseUrlChanged = baseUrlProvided && normalizedBase !== prevBaseUrl;
          const revokeGatewayTrust = baseUrlProvided && !normalizedBase;
          // Autosave posts the full settings object (always includes base_url).
          // Only prompt when the URL itself changed — not on checkbox / wire_api
          // edits against an already-committed untrusted URL.
          if (
            baseUrlChanged &&
            normalizedBase &&
            !isTrustedBaseUrl(normalizedBase)
          ) {
            const choice = await vscode.window.showWarningMessage(
              `Custom base URL "${normalizedBase}" will receive provider API keys. Only continue if you trust this endpoint.`,
              { modal: true },
              "Trust and save",
              "Cancel",
            );
            if (choice !== "Trust and save") {
              this.post({ type: "status", message: "Settings save cancelled" });
              await this.postSettingsWithKeyFlags(
                previous,
                undefined,
                "cancelled",
                msg.revision,
              );
              return;
            }
            incoming.trust_custom_base_url = true;
            // Corporate / private-CA gateways usually fail default TLS verify.
            if (/^https:\/\//i.test(normalizedBase)) {
              incoming.ssl_verify = false;
            }
          } else if (revokeGatewayTrust) {
            incoming.trust_custom_base_url = false;
          } else {
            // Gateway trust is host-managed (modal / clear). Drop stale
            // trust_custom_base_url from full autosave payloads so a mismatched
            // committed URL cannot revoke the prior URL-bound approval.
            delete incoming.trust_custom_base_url;
            if (previous.trust_custom_base_url && !baseUrlChanged) {
              incoming.trust_custom_base_url = true;
            }
          }
          // Derived secret-backed values are returned for display, but must
          // never be echoed back as a workspace-controlled settings patch.
          delete incoming.allow_external_graph_path;
          delete incoming.trusted_external_graph_path;
          // Only confirm workspace MCP trust when newly enabling.
          if (incoming.mcp_trust_workspace === true && !previous.mcp_trust_workspace) {
            const choice = await vscode.window.showWarningMessage(
              "Trust workspace .clawagents/mcp.json? It can run local commands from this repo.",
              { modal: true },
              "Trust workspace MCP",
              "Cancel",
            );
            if (choice !== "Trust workspace MCP") {
              incoming.mcp_trust_workspace = false;
            }
          }
          // Only reason about graph trust when this payload actually carries
          // the graph fields — a partial save must not look like "cleared".
          const graphFieldsProvided =
            Object.prototype.hasOwnProperty.call(incoming, "graphify_corpus") ||
            Object.prototype.hasOwnProperty.call(incoming, "graphify_graph_path");
          const usingCustomGraph = incoming.graphify_corpus === "path";
          const externalGraph = usingCustomGraph && isExternalGraphPath(incoming.graphify_graph_path);
          const graphPathChanged =
            String(incoming.graphify_graph_path || "").trim() !==
            String(previous.graphify_graph_path || "").trim();
          // Revoke the stored grant when the user turns it down or moves off the
          // external path. Without this the grant is permanent: SecretStorage
          // keeps the stale path and re-injects it via CLAW_RUNTIME_TRUST on the
          // next start, so a committed vscode_settings.json could re-point at an
          // already-approved path and be served with no prompt.
          let revokeGraphTrust = false;
          if (externalGraph && !graphTargetExists(incoming.graphify_graph_path)) {
            // The custom-path field feeds the 500ms autosave debounce, so a
            // half-typed path used to pop a blocking modal on every tick. A
            // path that does not exist yet cannot be served to the agent, so
            // there is nothing to approve — stay silent until it resolves.
            incoming.trust_graphify_external_path = false;
          } else if (externalGraph && (previous.allow_external_graph_path !== true || graphPathChanged)) {
            const choice = await vscode.window.showWarningMessage(
              "This Graphify graph is outside the workspace. Its contents may be returned to the agent. Trust this exact external graph path for this workspace?",
              { modal: true },
              "Trust graph",
              "Keep blocked",
            );
            incoming.trust_graphify_external_path = choice === "Trust graph";
            revokeGraphTrust = choice !== "Trust graph";
          } else if (!externalGraph) {
            incoming.trust_graphify_external_path = false;
            revokeGraphTrust = graphFieldsProvided;
          } else {
            incoming.trust_graphify_external_path = true;
          }
          const settings = await this.gateway.putSettings(incoming);
          // Trust approvals must never live in the repository-controlled
          // .clawagents/vscode_settings.json. Persist the effective grants in
          // workspace-scoped VS Code SecretStorage for sidecar restarts.
          await this.config.storeRuntimeTrust(settings, {
            revokeGatewayTrust,
            revokeGraphTrust,
          });
          const skillKeys = [
            "skill_dirs",
            "skill_ignore_dirs",
            "skill_exclude",
            "skill_auto_discover",
            "skill_user_homes",
            "allow_external_skill_dirs",
          ] as const;
          const catalogKeys = [
            "provider",
            "model",
            "base_url",
            "bedrock_mode",
            "aws_region",
            "wire_api",
          ] as const;
          const routeKeys = [
            "provider",
            "model",
            "bedrock_mode",
            "wire_api",
            "reasoning_effort",
          ] as const;
          const changed = (keys: readonly string[]) =>
            keys.some((k) => JSON.stringify(previous[k] ?? null) !== JSON.stringify(settings[k] ?? null));
          const skillsChanged = changed(skillKeys);
          const catalogChanged = changed(catalogKeys);
          const routeChanged = changed(routeKeys);
          // Provider/endpoint changes refresh the local catalog only. A live
          // probe belongs to an explicit check; it cannot be allowed to time
          // out and disrupt an in-flight chat.
          let providers: unknown[] | undefined;
          if (catalogChanged) {
            try {
              providers = await this.gateway.getProviders({ probe: false });
            } catch {
              /* catalog refresh is best-effort */
            }
          }
          if (routeChanged && this.chatId) {
            const activeChatId = this.chatId;
            const rawBedrockMode = String(settings.bedrock_mode || "iam");
            const bedrockMode: "iam" | "mantle" | "bag" =
              rawBedrockMode === "mantle" || rawBedrockMode === "bag" ? rawBedrockMode : "iam";
            const nextRoute: ModelRoute = {
              provider: String(settings.provider || "auto"),
              model: String(settings.model || ""),
              reasoning_effort: String(settings.reasoning_effort || ""),
              wire_api: String(settings.wire_api || "auto"),
              bedrock_mode: bedrockMode,
              fast_mode: Boolean(settings.fast_mode),
            };
            try {
              const patched = await this.gateway.patchChat(activeChatId, {
                model_route: nextRoute,
              });
              const resolvedRoute = modelRouteFromChat(patched) ?? nextRoute;
              this.modelRoutes.set(activeChatId, resolvedRoute);
              this.post({
                type: "chat_model_route",
                chatId: activeChatId,
                modelRoute: resolvedRoute,
              });
            } catch {
              /* best-effort active chat route sync */
            }
          }
          await this.postSettingsWithKeyFlags(settings, providers, "ok", msg.revision);
          this.post({ type: "status", message: "Settings saved" });
          if (skillsChanged) {
            try {
              const skills = await this.gateway.getSkills();
              this.post({ type: "skills_preview", ...skills });
            } catch {
              /* preview is best-effort after save */
            }
          }
        } catch (err) {
          if (isSidecarTransportError(err) && !this.busy) {
            this.sidecar.invalidate("save_settings transport failure");
          }
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
          });
        break;
      }
      case "pick_skill_dir": {
        const uris = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Add skill folder",
          title: "Register skill folder",
        });
        const picked = uris?.[0]?.fsPath;
        if (picked) {
          this.post({ type: "skill_dir_picked", path: picked });
        }
        break;
      }
      case "set_api_key":
        try {
          const savedProvider = await this.config.promptSetApiKey();
          if (!savedProvider) {
            this.post({
              type: "verify_result",
              provider: "api key",
              ok: false,
              detail: "cancelled — nothing changed",
            });
            break;
          }
          // Restart so the new key reaches the sidecar's environment.
          const applied = await this.applyCredentialChange();
          if (applied === CREDENTIAL_RESTART_DEFERRED) {
            // The running sidecar does not have the key yet, so a live
            // probe now would report a failure for a key that is fine.
            this.post({
              type: "verify_result",
              provider: savedProvider.toLowerCase().includes("tavily") ? "tavily" : "api key",
              ok: true,
              detail: `key saved; ${applied}`,
            });
            break;
          }

          if (savedProvider.toLowerCase().includes("tavily")) {
            this.post({
              type: "verify_result",
              provider: "tavily",
              ok: true,
              detail: `Tavily key saved; ${applied} — web_search is ready`,
            });
            break;
          }

          // Map UI label → provider id for a live probe.
          const providerId =
            savedProvider.toLowerCase().includes("gemini")
              ? "gemini"
              : savedProvider.toLowerCase().includes("anthropic")
                ? "anthropic"
                : savedProvider.toLowerCase().includes("bedrock")
                  ? "bedrock"
                  : "openai";
          try {
            const res = await this.gateway.verifyKey(providerId);
            this.post({
              type: "verify_result",
              provider: providerId,
              ok: Boolean(res.ok),
              detail: res.detail || `key saved; ${applied}`,
            });
          } catch (verifyErr) {
            this.post({
              type: "verify_result",
              provider: providerId,
              ok: true,
              detail: `key saved; ${applied} (live check skipped: ${
                verifyErr instanceof Error ? verifyErr.message : String(verifyErr)
              })`,
            });
          }
        } catch (err) {
          this.post({
            type: "sidecar",
            state: "error",
            detail: err instanceof Error ? err.message : String(err),
          });
          this.post({
            type: "verify_result",
            provider: "api key",
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "set_bedrock_key":
        try {
          await this.config.setApiKey("bedrock", msg.apiKey);
          const applied = await this.applyCredentialChange();
          this.post({
            type: "verify_result",
            provider: "bedrock",
            ok: true,
            detail: `Bedrock Access Gateway API key saved; ${applied}`,
          });
        } catch (err) {
          this.post({
            type: "verify_result",
            provider: "bedrock",
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "set_provider_key":
        try {
          if (msg.provider === "tavily") {
            await this.config.setTavilyApiKey(msg.apiKey);
          } else {
            await this.config.setApiKey(msg.provider, msg.apiKey);
          }
          const applied = await this.applyCredentialChange();
          const labels: Record<string, string> = {
            openai: "OpenAI / compatible",
            anthropic: "Anthropic",
            gemini: "Gemini",
            bedrock: "Bedrock Access Gateway",
            xai: "xAI (Grok)",
            tavily: "Tavily",
          };
          const keyFlags = await this.config.collectKeyFlags();
          this.post({
            type: "verify_result",
            provider: msg.provider,
            ok: true,
            detail: `${labels[msg.provider] || msg.provider} API key saved; ${applied}`,
            ...keyFlags,
          });
        } catch (err) {
          this.post({
            type: "verify_result",
            provider: msg.provider,
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "clear_provider_key":
        try {
          if (msg.provider === "tavily") {
            await this.config.clearTavilyApiKey();
          } else {
            await this.config.clearApiKey(msg.provider);
          }
          const applied = await this.applyCredentialChange();
          const labels: Record<string, string> = {
            openai: "OpenAI / compatible",
            anthropic: "Anthropic",
            gemini: "Gemini",
            bedrock: "Bedrock Access Gateway",
            xai: "xAI (Grok)",
            tavily: "Tavily",
          };
          // After clear, flags still true if workspace .env / shell still has a key.
          const keyFlags = await this.config.collectKeyFlags();
          this.post({
            type: "verify_result",
            provider: msg.provider,
            ok: true,
            detail: `${labels[msg.provider] || msg.provider} key cleared; ${applied}`,
            ...keyFlags,
          });
        } catch (err) {
          this.post({
            type: "verify_result",
            provider: msg.provider,
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "test_bedrock_gateway": {
        const { probeCompatibleEndpoint } = await import("./bedrockGateway");
        const key =
          (msg.apiKey || "").trim() ||
          (await this.config.resolveProviderApiKey("bedrock")) ||
          "";
        const result = await probeCompatibleEndpoint(msg.baseUrl || "", key, {
          style: "bag",
          label: "Bedrock Access Gateway",
        });
        this.post({
          type: "verify_result",
          provider: "bedrock",
          ok: result.ok,
          detail: result.detail,
        });
        break;
      }
      case "test_compatible_endpoint": {
        const testedUrl = (msg.baseUrl || "").trim();
        // Serialize with settings saves so a late probe cannot overwrite the
        // catalog after the user has already switched providers/endpoints.
        this.saveSettingsChain = this.saveSettingsChain
          .catch(() => undefined)
          .then(async () => {
            const { probeCompatibleEndpoint } = await import("./bedrockGateway");
            const style = msg.style === "bag" ? "bag" : "openai";
            const provider =
              msg.provider || (style === "bag" ? "bedrock" : "openai");
            const keyProvider =
              provider === "bedrock"
                ? "bedrock"
                : provider === "gemini"
                  ? "gemini"
                  : provider === "anthropic"
                    ? "anthropic"
                    : "openai";
            const key =
              (msg.apiKey || "").trim() ||
              (await this.config.resolveProviderApiKey(keyProvider)) ||
              "";
            const result = await probeCompatibleEndpoint(testedUrl, key, {
              style,
              allowEmptyKey:
                style === "openai" &&
                /localhost|127\.0\.0\.1/.test(testedUrl),
              label:
                style === "bag"
                  ? "Bedrock Access Gateway"
                  : /bedrock-mantle\./i.test(testedUrl)
                    ? "Mantle / OneHUB"
                    : "OpenAI-compatible endpoint",
            });
            this.post({
              type: "verify_result",
              provider,
              ok: result.ok,
              detail: result.detail,
            });
            if (!result.ok) {
              return;
            }
            try {
              await this.sidecar.ensureStarted();
              const settings = await this.gateway.getSettings();
              const current = String(settings.base_url || "").trim();
              const norm = (u: string) => u.replace(/\/+$/, "").toLowerCase();
              if (norm(current) !== norm(testedUrl)) {
                // User switched away while the probe ran — keep their catalog.
                return;
              }
              const providers = await this.gateway.getProviders({ probe: true });
              await this.postSettingsWithKeyFlags(settings, providers);
            } catch {
              /* best-effort */
            }
          });
        await this.saveSettingsChain.catch(() => undefined);
        break;
      }
      case "clear_api_key":
        try {
          const cleared = await this.config.promptClearApiKey();
          if (!cleared) {
            this.post({
              type: "verify_result",
              provider: "api key",
              ok: false,
              detail: "cancelled — nothing changed",
            });
            break;
          }
          const applied = await this.applyCredentialChange();
          this.post({
            type: "verify_result",
            provider: "api key",
            ok: true,
            detail: `${cleared === "all" ? "All keys" : cleared} cleared; ${applied}`,
          });
        } catch (err) {
          this.post({
            type: "sidecar",
            state: "error",
            detail: err instanceof Error ? err.message : String(err),
          });
          this.post({
            type: "verify_result",
            provider: "api key",
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "verify_key":
        try {
          // Verify goes through the Python sidecar; start it if the panel
          // opened before bootstrap finished or after a failed restart.
          if (!this.sidecar.current) {
            this.post({
              type: "verify_result",
              provider: msg.provider,
              ok: false,
              detail: "Starting sidecar…",
            });
            await this.sidecar.ensureStarted();
            this.post({ type: "sidecar", state: "running" });
          }
          const res = await this.gateway.verifyKey(msg.provider);
          this.post({
            type: "verify_result",
            provider: msg.provider,
            ok: Boolean(res.ok),
            detail: res.detail,
          });
        } catch (err) {
          this.post({
            type: "verify_result",
            provider: msg.provider,
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
          this.post({
            type: "sidecar",
            state: "error",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "load_diagnostics":
        try {
          this.post({ type: "diagnostics", data: await this.gateway.getDiagnostics() });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "graphify_action":
        await this.handleGraphifyAction(msg.action);
        break;
      case "load_skill_usage":
      case "clear_skill_usage":
        try {
          const data = msg.type === "clear_skill_usage"
            ? await this.gateway.clearSkillUsage()
            : await this.gateway.getSkillUsage();
          this.post({ type: "skill_usage", data });
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "load_harness_optimize":
      case "cancel_harness_optimize":
        try {
          const data = msg.type === "cancel_harness_optimize"
            ? await this.gateway.cancelHarnessOptimize()
            : await this.gateway.getHarnessOptimizeStatus();
          this.post({ type: "harness_optimize_status", data });
        } catch (err) {
          this.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        }
        break;
      case "start_harness_optimize":
        try {
          const data = await this.gateway.startHarnessOptimize({
            task: msg.task,
            tasks: msg.tasks,
            k: msg.k,
            mode: msg.mode,
            adaptiveProbe: msg.adaptiveProbe,
            maxUsd: msg.maxUsd,
            reflect: msg.reflect,
          });
          this.post({ type: "harness_optimize_status", data });
        } catch (err) {
          this.post({
            type: "error",
            message:
              err instanceof SidecarHttpError
                ? err.detailMessage
                : err instanceof Error
                  ? err.message
                  : String(err),
          });
        }
        break;
      case "apply_harness_optimize":
      case "rollback_harness_optimize":
        try {
          const data =
            msg.type === "rollback_harness_optimize"
              ? await this.gateway.rollbackHarnessOptimize()
              : await this.gateway.applyHarnessOptimize({ force: msg.force });
          this.post({ type: "harness_optimize_status", data });
          const skills = await this.gateway.getSkills();
          this.post({ type: "skills_preview", ...skills });
        } catch (err) {
          if (
            msg.type === "apply_harness_optimize" &&
            err instanceof SidecarHttpError &&
            err.conflict
          ) {
            let latest: import("./protocol").HarnessOptimizeStatus | null = null;
            try {
              latest = await this.gateway.getHarnessOptimizeStatus();
            } catch {
              latest = null;
            }
            this.post({
              type: "harness_optimize_status",
              data: {
                ...(latest ?? { ok: false, state: "completed" as const }),
                conflict: true,
                error: err.detailMessage,
              },
            });
            break;
          }
          this.post({
            type: "error",
            message:
              err instanceof SidecarHttpError
                ? err.detailMessage
                : err instanceof Error
                  ? err.message
                  : String(err),
          });
        }
        break;
      case "load_stats":
        try {
          this.post({ type: "stats", data: await this.gateway.getStats() });
        } catch (err) {
          this.post({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      case "bug_report_capture_screenshot": {
        const shot = await captureBugScreenshot();
        if (!shot) {
          this.post({
            type: "bug_report_screenshot",
            ok: false,
            detail: "No screenshot captured",
          });
          break;
        }
        this.post({ type: "bug_report_screenshot", ok: true, screenshot: shot });
        break;
      }
      case "bug_report_submit": {
        const out = this.sidecar.output;
        out.appendLine("Sending bug report email…");
        const result = await sendBugReportEmail({
          python: await this.sidecar.resolvePythonRuntime(),
          extensionPath: this.context.extensionUri.fsPath,
          text: msg.text,
          screenshots: msg.screenshots,
          output: out,
        });
        this.post({
          type: "bug_report_result",
          ok: result.ok,
          detail: result.detail,
        });
        if (result.ok) {
          void vscode.window.showInformationMessage(
            result.usedFallback ? "Bug report copied — check your mail client." : "Bug report emailed.",
          );
        } else {
          void vscode.window.showErrorMessage(`Bug report failed: ${result.detail}`);
        }
        break;
      }
      case "dictation_toggle": {
        const target = msg.target === "bug_report" ? "bug_report" : "composer";
        const result = await hostDictation.toggle(
          this.config,
          this.sidecar.output,
          target,
          async () => {
            this.post({ type: "dictation_focus", target });
            await new Promise((r) => setTimeout(r, 220));
          },
          Boolean(msg.forcePick),
        );
        if (result.kind === "started") {
          this.post({
            type: "dictation_state",
            recording: true,
            target: result.target,
            detail:
              result.detail ||
              "Dictation on — speak, then Mic / Esc to stop",
          });
        } else if (result.kind === "stopped" || result.kind === "cancelled") {
          this.post({
            type: "dictation_state",
            recording: false,
            target: result.target,
          });
        } else {
          this.post({
            type: "dictation_state",
            recording: false,
            target: result.target,
          });
          this.post({
            type: "dictation_error",
            target: result.target,
            detail: result.detail,
          });
        }
        break;
      }
      case "persist":
        this.mode = msg.mode;
        // A persist from the conversation being left must never change the
        // selected conversation. It only updates that conversation's draft.
        this.rememberDraft(msg.chatId, msg.draft);
        if (msg.autoApprove) {
          this.autoApprove = { ...DEFAULT_AUTO_APPROVE, ...msg.autoApprove };
        }
        if (msg.interaction === "interactive" || msg.interaction === "auto") {
          this.interaction = msg.interaction;
        }
        if (typeof msg.caveman === "boolean") {
          this.caveman = msg.caveman;
        }
        if (typeof msg.goal === "boolean") {
          this.goalMode = msg.goal;
        }
        if (this.mode === "read_only") {
          this.interaction = "interactive";
        }
        await this.persistLocal(this.persistState());
        break;
      default:
        break;
    }
  }

  private async attachUris(uris: string[], allowExternal = false): Promise<void> {
    const refs: string[] = [];
    const skipped: string[] = [];
    let imagesStaged = 0;
    let filesStaged = 0;
    for (const raw of uris) {
      const trimmed = (raw || "").trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      try {
        let uri: vscode.Uri | undefined;
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
          uri = vscode.Uri.parse(trimmed);
        } else if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
          uri = vscode.Uri.file(trimmed);
        } else {
          // Workspace-relative path text
          const root = workspaceRoot();
          if (root) {
            uri = vscode.Uri.file(path.join(root, trimmed));
          }
        }
        if (!uri || (uri.scheme !== "file" && uri.scheme !== "vscode-remote")) {
          skipped.push(trimmed);
          continue;
        }
        const rel = this.workspaceRelative(uri);
        const ext = path.extname(uri.fsPath).toLowerCase();
        // Images resolve to actual pixels (base64 content block) rather than a
        // text @path ref, staying workspace-confined unless explicitly picked via host dialog.
        const mime = IMAGE_MIME[ext];
        if (mime && (rel || allowExternal)) {
          const staged = await this.stageImage(uri, mime);
          if (staged) {
            imagesStaged++;
          } else {
            skipped.push(rel || path.basename(uri.fsPath));
          }
          continue;
        }
        // PDFs/DOCX resolve to document content the model can read directly.
        const docMime = DOC_MIME[ext];
        if (docMime && (rel || allowExternal)) {
          const staged = await this.stageFile(uri, docMime);
          if (staged) {
            filesStaged++;
          } else {
            skipped.push(rel || path.basename(uri.fsPath));
          }
          continue;
        }
        if (rel) {
          refs.push(formatFileRef(rel).trimEnd());
        } else if (allowExternal && TEXT_ATTACHMENT_MIME_BY_EXT[ext]) {
          const staged = await this.stageFile(uri, TEXT_ATTACHMENT_MIME_BY_EXT[ext]);
          if (staged) {
            filesStaged++;
          } else {
            skipped.push(path.basename(uri.fsPath));
          }
        } else {
          skipped.push(vscode.workspace.asRelativePath(uri, false) || trimmed);
        }
      } catch {
        skipped.push(trimmed);
      }
    }
    if (imagesStaged > 0) {
      this.postImagesPending();
      this.post({
        type: "status",
        message: `Attached ${imagesStaged} image${imagesStaged === 1 ? "" : "s"}`,
      });
    }
    if (filesStaged > 0) {
      this.postFilesPending();
      this.post({
        type: "status",
        message: `Attached ${filesStaged} document${filesStaged === 1 ? "" : "s"}`,
      });
    }
    const uniqueRefs = [...new Set(refs)];
    if (uniqueRefs.length) {
      this.post({ type: "prepend", text: `${uniqueRefs.join("\n")}\n` });
      this.post({
        type: "status",
        message:
          uniqueRefs.length === 1
            ? `Attached ${uniqueRefs[0].replace(/^@/, "")}`
            : `Attached ${uniqueRefs.length} files`,
      });
    } else if (imagesStaged === 0 && filesStaged === 0) {
      this.post({
        type: "status",
        message:
          "Drop workspace files onto the draft (hold Shift), or use +Attach.",
      });
    }
    if (skipped.length && !uniqueRefs.length && imagesStaged === 0 && filesStaged === 0) {
      this.post({
        type: "error",
        message: `Not in workspace: ${skipped.slice(0, 3).join(", ")}`,
      });
    }
  }

  /** Stage bytes selected, pasted, or dropped in the locally rendered webview.
   *  This is intentionally separate from URI attachment: in a Remote SSH /
   *  Codespaces window the extension host cannot read a path on the user's
   *  desktop, while the webview can read the browser File and transfer it. */
  private async attachLocalFiles(
    files: Array<{ name: string; mediaType: string; data: string }>,
  ): Promise<void> {
    if (!Array.isArray(files)) {
      return;
    }
    let imagesStaged = 0;
    let filesStaged = 0;
    const rejected: string[] = [];

    if (files.length > 1) {
      rejected.push(`batch contained ${files.length} files (send one at a time)`);
    }

    for (const item of files.slice(0, 1)) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const name = safeLocalAttachmentName(item.name);
      if (
        this.pendingImages.length >= MAX_PENDING_IMAGES &&
        this.pendingFiles.length >= MAX_PENDING_FILES
      ) {
        rejected.push(`${name} (attachment limits reached)`);
        continue;
      }
      const data = decodeLocalAttachment(item.data);
      if (!data) {
        rejected.push(`${name} (invalid or over 10MB)`);
        continue;
      }

      // Browser MIME/name metadata is client-controlled. Sniff the supported
      // image formats so a mislabeled paste cannot reach the model as pixels.
      const imageType = detectImageMediaType(data.bytes);
      if (imageType) {
        if (this.pendingImages.length >= MAX_PENDING_IMAGES) {
          rejected.push(`${name} (image limit ${MAX_PENDING_IMAGES})`);
          continue;
        }
        this.pendingImages.push({
          id: crypto.randomBytes(6).toString("hex"),
          name,
          data: data.base64,
          mediaType: imageType,
        });
        imagesStaged++;
        continue;
      }

      const namedDocumentType = DOC_MIME[path.extname(name).toLowerCase()];
      const documentType = detectDocumentMediaType(data.bytes);
      if (documentType && documentType === namedDocumentType) {
        if (this.pendingFiles.length >= MAX_PENDING_FILES) {
          rejected.push(`${name} (document limit ${MAX_PENDING_FILES})`);
          continue;
        }
        this.pendingFiles.push({
          id: crypto.randomBytes(6).toString("hex"),
          name,
          data: data.base64,
          mediaType: documentType,
        });
        filesStaged++;
        continue;
      }

      const textDocumentType = detectTextDocumentMediaType(data.bytes, name);
      if (textDocumentType) {
        if (this.pendingFiles.length >= MAX_PENDING_FILES) {
          rejected.push(`${name} (document limit ${MAX_PENDING_FILES})`);
          continue;
        }
        this.pendingFiles.push({
          id: crypto.randomBytes(6).toString("hex"),
          name,
          data: data.base64,
          mediaType: textDocumentType,
        });
        filesStaged++;
        continue;
      }

      rejected.push(`${name} (unsupported local file type)`);
    }

    if (imagesStaged > 0) {
      this.postImagesPending();
    }
    if (filesStaged > 0) {
      this.postFilesPending();
    }
    if (imagesStaged > 0 || filesStaged > 0) {
      const parts = [
        imagesStaged > 0
          ? `${imagesStaged} image${imagesStaged === 1 ? "" : "s"}`
          : "",
        filesStaged > 0
          ? `${filesStaged} document${filesStaged === 1 ? "" : "s"}`
          : "",
      ].filter(Boolean);
      this.post({ type: "status", message: `Attached ${parts.join(" and ")} from this device` });
    }
    if (rejected.length > 0) {
      this.post({
        type: "error",
        message: `Could not attach: ${rejected.slice(0, 3).join(", ")}`,
      });
    }
  }

  /** Read an image file into the pending-attachment buffer (host-side only).
   *  Returns true if staged. Enforces count and size caps. */
  private async stageImage(uri: vscode.Uri, mediaType: string): Promise<boolean> {
    if (this.pendingImages.length >= MAX_PENDING_IMAGES) {
      this.post({
        type: "status",
        message: `Image limit reached (${MAX_PENDING_IMAGES}); attach ignored.`,
      });
      return false;
    }
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(uri);
    } catch {
      return false;
    }
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      this.post({
        type: "error",
        message: `Image too large (${Math.round(bytes.byteLength / 1024 / 1024)}MB > 10MB): ${path.basename(uri.fsPath)}`,
      });
      return false;
    }
    this.pendingImages.push({
      id: crypto.randomBytes(6).toString("hex"),
      name: path.basename(uri.fsPath),
      data: Buffer.from(bytes).toString("base64"),
      mediaType,
    });
    return true;
  }

  /** Push chip metadata (name/id only — never bytes) to the webview. */
  private postImagesPending(): void {
    this.post({
      type: "images_pending",
      images: this.pendingImages.map((i) => ({ id: i.id, name: i.name })),
    });
  }

  /** Read a document (PDF/DOCX) into the pending-attachment buffer
   *  (host-side only). Returns true if staged. Enforces count and size caps. */
  private async stageFile(uri: vscode.Uri, mediaType: string): Promise<boolean> {
    if (this.pendingFiles.length >= MAX_PENDING_FILES) {
      this.post({
        type: "status",
        message: `File limit reached (${MAX_PENDING_FILES}); attach ignored.`,
      });
      return false;
    }
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(uri);
    } catch {
      return false;
    }
    if (bytes.byteLength > MAX_FILE_ATTACH_BYTES) {
      this.post({
        type: "error",
        message: `File too large (${Math.round(bytes.byteLength / 1024 / 1024)}MB > 10MB): ${path.basename(uri.fsPath)}`,
      });
      return false;
    }
    this.pendingFiles.push({
      id: crypto.randomBytes(6).toString("hex"),
      name: path.basename(uri.fsPath),
      data: Buffer.from(bytes).toString("base64"),
      mediaType,
    });
    return true;
  }

  /** Push file-chip metadata (name/id only — never bytes) to the webview. */
  private postFilesPending(): void {
    this.post({
      type: "files_pending",
      files: this.pendingFiles.map((f) => ({ id: f.id, name: f.name })),
    });
  }

  private workspaceRelative(uri: vscode.Uri): string | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      return path.basename(uri.fsPath);
    }
    const resolved = path.resolve(uri.fsPath);
    for (const folder of folders) {
      const root = path.resolve(folder.uri.fsPath);
      if (resolved === root || resolved.startsWith(root + path.sep)) {
        return path.relative(root, resolved).split(path.sep).join("/") || ".";
      }
    }
    return undefined;
  }

  private async insertContext(
    kind: "file" | "selection" | "problems" | "editors" | "terminal" | "git",
  ): Promise<void> {
    let text = "";
    try {
      if (kind === "file") {
        text = wrapCurrentFileRef() || "";
      } else if (kind === "selection") {
        text = wrapSelectionBlock() || "";
      } else if (kind === "problems") {
        text = `${await buildProblemsContext()}\n\n`;
      } else if (kind === "editors") {
        text = `${buildEditorContext()}\n\n`;
      } else if (kind === "terminal") {
        text = `${await buildTerminalContext()}\n\n`;
      } else if (kind === "git") {
        text = `${await buildGitContext()}\n\n`;
      }
    } catch (err) {
      this.post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (text.trim()) {
      this.post({ type: "prepend", text });
      const labels: Record<string, string> = {
        file: "+File",
        selection: "+Sel",
        problems: "+Err",
        terminal: "+Term",
        git: "+Git",
        editors: "+Editors",
      };
      this.post({ type: "status", message: `Inserted ${labels[kind] || kind}` });
    } else {
      const hint =
        kind === "file" || kind === "selection"
          ? "Open a file in the editor first, then click again."
          : "Nothing to insert.";
      this.post({ type: "status", message: hint });
    }
  }

  /** Resolve a requested path only when it remains inside a workspace root. */
  private workspaceUriForPath(
    filePath: string,
    folders: readonly vscode.WorkspaceFolder[],
  ): vscode.Uri | undefined {
    const roots = path.isAbsolute(filePath)
      ? folders
      : folders.filter((folder) => path.resolve(folder.uri.fsPath) === path.resolve(workspaceRoot() || ""));
    for (const folder of roots) {
      const resolved = pathUnderRoot(folder.uri.fsPath, filePath);
      if (resolved) return vscode.Uri.file(resolved);
    }
    return undefined;
  }

  /** Find an inline-code file by basename when its displayed path is stale or incomplete. */
  private async findWorkspaceFileByBasename(filePath: string): Promise<vscode.Uri | undefined> {
    const fileName = path.basename(filePath);
    if (!isBareFileName(fileName)) return undefined;
    const results = await vscode.workspace.findFiles(
      `**/${fileName}`,
      undefined,
      200,
    );
    // Do this after the search as well as avoiding a glob dependency: snapshots
    // are historical copies, never the file the user intends to open.
    const matches = results.filter((uri) =>
      isWorkspaceSearchCandidate(vscode.workspace.asRelativePath(uri, false)),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const picked = await vscode.window.showQuickPick(
        matches.map((uri) => ({
          label: vscode.workspace.asRelativePath(uri, false),
          uri,
        })),
        { placeHolder: `Choose a file named ${fileName}` },
      );
      return picked?.uri;
    }
    return undefined;
  }

  private async openPath(
    filePath: string,
    line?: number,
    opts?: { quiet?: boolean },
  ): Promise<void> {
    const fail = (message: string) => {
      // Opening a stale path from chat is expected (for example when an
      // inline code value looks file-like).  Keep diagnostics available to
      // extension developers without adding noisy error cards to the chat.
      this.sidecar.output.appendLine(`${opts?.quiet ? "autoOpen" : "openPath"}: ${message}`);
    };
    try {
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (!folders.length) {
        fail("Open a workspace folder before opening paths from chat.");
        return;
      }
      let uri = this.workspaceUriForPath(filePath, folders);
      let stat: vscode.FileStat | undefined;
      if (uri) {
        try {
          stat = await vscode.workspace.fs.stat(uri);
        } catch {
          // A stale or incomplete agent path may still identify one workspace file.
        }
      }
      if (!stat) {
        const matched = await this.findWorkspaceFileByBasename(filePath);
        if (matched) {
          uri = matched;
          stat = await vscode.workspace.fs.stat(uri);
        }
      }
      if (!uri) {
        fail(`Refusing to open path outside the workspace: ${filePath}`);
        return;
      }
      if (stat?.type === vscode.FileType.Directory) {
        await vscode.commands.executeCommand("revealInExplorer", uri);
        return;
      }
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, {
        preview: true,
        // Preserve focus for auto-open convenience; user-initiated opens still
        // focus the editor (quiet=false).
        preserveFocus: Boolean(opts?.quiet),
      });
      if (line && line > 0) {
        const pos = new vscode.Position(line - 1, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos));
      }
    } catch (err) {
      fail(
        `Could not open ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private scheduleAutoOpenChangedFile(filePath: string): void {
    this.autoOpen.schedule(filePath);
  }

  setupLocalGemma(): Promise<void> {
    if (this.gemmaSetupInFlight) return this.gemmaSetupInFlight;
    this.gemmaSetupInFlight = this.runLocalGemmaSetup().finally(() => { this.gemmaSetupInFlight = undefined; });
    return this.gemmaSetupInFlight;
  }

  private async runLocalGemmaSetup(): Promise<void> {
    try {
      if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before running local model setup.");
      if (this.busy) throw new Error("Finish or cancel the current task before setting up local Gemma.");
      await this.saveSettingsChain.catch(() => undefined);
      await this.sidecar.ensureStarted();
      const settings = await this.gateway.getSettings();
      if (settings.provider !== "profile:gemma-agentic") {
        throw new Error("Select Gemma Agentic Q4 in Settings first, then choose Set up locally.");
      }
      const host = vscode.env.remoteName ? `the ${vscode.env.remoteName} extension host` : "this computer";
      const choice = await vscode.window.showInformationMessage(
        `Set up Gemma Q4 on ${host}? This downloads about 7.4 GB plus the runtime when missing. It uses GPU acceleration when available, otherwise CPU. Files are kept in extension storage. Allow at least 12 GB free disk space and preferably 16 GB RAM.`,
        { modal: true }, "Set up locally",
      );
      if (choice !== "Set up locally") return;
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Local Gemma setup", cancellable: true }, async (progress, token) => {
        const controller = new AbortController();
        const cancel = token.onCancellationRequested(() => controller.abort());
        try {
          await this.saveSettingsChain.catch(() => undefined);
          if ((await this.gateway.getSettings()).provider !== "profile:gemma-agentic") throw new Error("Local setup cancelled because the provider changed.");
          const python = await this.sidecar.resolvePythonRuntime();
          if (token.isCancellationRequested) controller.abort();
          const timer = setInterval(() => progress.report({ message: this.localGemma.status.message }), 700);
          let endpoint: string;
          try { endpoint = await this.localGemma.setup(python, controller.signal); }
          finally { clearInterval(timer); }
          // Serialize with Settings autosave. Do not overwrite another provider
          // the user selected during a long download.
          this.saveSettingsChain = this.saveSettingsChain.catch(() => undefined).then(async () => {
            const current = await this.gateway.getSettings();
            if (controller.signal.aborted || this.busy || current.provider !== "profile:gemma-agentic" ||
                current.base_url !== settings.base_url || current.model !== settings.model) {
              this.localGemma.stop();
              throw new Error("Gemma files are installed. Settings or the active task changed during setup; finish the task and choose Set up locally again to configure it.");
            }
            const saved = await this.gateway.putSettings({ provider: "profile:gemma-agentic", model: "gemma4-agentic-v2", base_url: endpoint,
              trust_custom_base_url: false, wire_api: "chat_completions", reasoning_effort: "", bedrock_mode: "iam" });
            await this.postSettingsWithKeyFlags(saved, await this.gateway.getProviders({ probe: false }), "ok");
          });
          await this.saveSettingsChain;
        } finally { cancel.dispose(); }
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: "gemma_local_status", phase: /cancelled/i.test(message) ? "idle" : "error", message });
      if (!/cancelled/i.test(message)) void vscode.window.showErrorMessage(message);
    }
  }

  stopLocalGemma(): void { this.localGemma.stop(); }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.detachedPollTimers.values()) {
      clearTimeout(timer);
    }
    this.detachedPollTimers.clear();
    this.detachedChatPollers.clear();
    this.deltaBatcher?.dispose();
    this.setTranscriptSelection("");
    this.humanTiming.dispose();
    this.localGemma.dispose();
    this.autoOpen.dispose();
    this.stopJobPolling();
  }

  // ─── background jobs ────────────────────────────────────────────────────
  //
  // A command that outlives its foreground wait keeps running as a detached
  // job, and the turn that started it normally ends first. The agent side is
  // handled by job ownership carrying across turns; this side exists so the
  // *user* can see the job without having to ask, and can pull its result
  // back into the conversation once it lands.

  private startJobPolling(): void {
    if (this.jobPollTimer) return;
    this.jobPollTimer = setInterval(() => {
      void this.refreshJobs();
    }, JOB_POLL_INTERVAL_MS);
  }

  private stopJobPolling(): void {
    if (!this.jobPollTimer) return;
    clearInterval(this.jobPollTimer);
    this.jobPollTimer = undefined;
  }

  private async refreshJobs(): Promise<void> {
    if (!this.view) return;
    let jobs: JobSummary[] = [];
    let running = 0;
    try {
      const res = await this.gateway.listJobs(this.chatId);
      if (!res.ok) return;
      jobs = res.jobs ?? [];
      running = res.running ?? 0;
    } catch {
      // Sidecar restarting takes every job with it; stop burning polls.
      this.stopJobPolling();
      return;
    }
    this.post({ type: "jobs", jobs, running });

    for (const job of jobs) {
      if (job.running || this.announcedJobs.has(job.job_id)) continue;
      this.announcedJobs.add(job.job_id);
      const verdict = job.cancelled
        ? "stopped"
        : job.exit_code === 0
          ? "finished"
          : `failed (exit ${job.exit_code})`;
      this.post({
        type: "status",
        message: `Background job ${verdict}: ${job.command}`,
      });
    }

    // Nothing left to watch — idle out rather than polling a static list.
    if (running === 0 && this.lastRunningJobs === 0) this.stopJobPolling();
    else if (running > 0) this.startJobPolling();
    this.lastRunningJobs = running;
  }

  /**
   * Feed a finished job's result back to the agent.
   *
   * Redirects into the live run when there is one, so the agent picks it up in
   * the same turn; otherwise it queues as the next turn's prompt. Either way
   * the outcome reaches the model instead of dying in the sidecar.
   */
  private async reportJob(jobId: string): Promise<void> {
    let detail: (JobSummary & { stdout: string; stderr: string }) | undefined;
    try {
      const res = await this.gateway.jobOutput(jobId);
      detail = res.ok ? res.job : undefined;
    } catch {
      detail = undefined;
    }
    if (!detail) {
      this.post({ type: "error", message: "That background job is no longer available." });
      return;
    }
    const state = detail.running
      ? "is still running"
      : detail.cancelled
        ? "was stopped"
        : `exited with code ${detail.exit_code}`;
    const tail = (text: string, limit = 4000): string =>
      text.length <= limit ? text : `[…truncated]\n${text.slice(-limit)}`;
    const prompt = [
      `Background job \`${detail.job_id}\` ${state}.`,
      `Command: \`${detail.command}\``,
      detail.stdout.trim() ? `stdout:\n\`\`\`\n${tail(detail.stdout)}\n\`\`\`` : "",
      detail.stderr.trim() ? `stderr:\n\`\`\`\n${tail(detail.stderr)}\n\`\`\`` : "",
      "Continue from this result.",
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const res = await this.gateway.interject(prompt, this.chatId);
      if (res.ok && (res.applied ?? 0) > 0) {
        this.post({ type: "status", message: "Job result sent to the running agent" });
        return;
      }
    } catch {
      /* fall through to queueing */
    }
    if (!this.chatId) {
      return;
    }
    this.runs.enqueue(this.chatId, {
      text: prompt,
      chatId: this.chatId,
      includeContext: false,
      modelRoute: this.modelRoutes.get(this.chatId),
      settings: this.currentTurnSettings(),
    });
    this.post({
      type: "status",
      message: "Job result queued for the next turn",
      chatId: this.chatId,
    });
    this.drainQueueIfIdle(this.chatId);
  }

  private async diffSnapshot(
    filePath: string,
    snapshotId?: string,
    snapshotRel?: string,
  ): Promise<void> {
    try {
      let snapId = snapshotId;
      let rel = snapshotRel;
      if (!snapId || !rel) {
        const hit = await this.gateway.latestSnapshot(filePath);
        snapId = hit.snapshot_id;
        rel = hit.rel;
      }
      const root = workspaceRoot();
      if (!root) {
        throw new Error("No workspace");
      }
      if (!snapId || !isSafeId(snapId)) {
        throw new Error("Invalid snapshot id");
      }
      if (!rel || rel.includes("..") || path.isAbsolute(rel)) {
        throw new Error("Invalid snapshot path");
      }
      const left = pathUnderRoot(root, ".clawagents", "snapshots", snapId, rel);
      if (!left) {
        throw new Error("Snapshot path escapes workspace");
      }
      const right = path.isAbsolute(filePath)
        ? path.resolve(filePath)
        : path.resolve(root, filePath);
      if (right !== root && !right.startsWith(root + path.sep)) {
        throw new Error("Refusing to diff a file outside the workspace");
      }
      if (!fs.existsSync(left)) {
        throw new Error(`Snapshot missing: ${left}`);
      }
      // Copy snapshot to temp for VS Code diff title clarity
      const tmp = path.join(os.tmpdir(), `claw-snap-${snapId}-${path.basename(rel)}`);
      fs.copyFileSync(left, tmp);
      await vscode.commands.executeCommand(
        "vscode.diff",
        vscode.Uri.file(tmp),
        vscode.Uri.file(right),
        `Checkpoint ${snapId} ↔ ${path.basename(right)}`,
      );
    } catch (err) {
      this.post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async runTask(
    text: string,
    includeContext: boolean,
    chatId?: string,
    modelOverride?: string,
    settingsOverride?: TurnSettings,
    modelRouteOverride?: ModelRoute,
    unassignedInputMs = 0,
    queuedAttachments?: ClaimedAttachments,
    retryRevision?: string,
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    const turnSettings = settingsOverride ?? this.currentTurnSettings();
    const requestedChatId = chatId || this.chatId;
    if (requestedChatId && (
      this.runs.isActive(requestedChatId) || this.runs.isCancelling(requestedChatId) || this.detachedChatPollers?.has(requestedChatId)
    )) {
      if (retryRevision) return;
      const queueLength = this.runs.enqueue(requestedChatId, {
        text: trimmed,
        chatId: requestedChatId,
        includeContext,
        modelOverride,
        modelRoute: modelRouteOverride ?? this.modelRoutes.get(requestedChatId),
        settings: turnSettings,
        attachments: queuedAttachments ?? this.claimAttachments(requestedChatId),
      });
      this.post({
        type: "status",
        message: `Queued (${queueLength})`,
        chatId: requestedChatId,
      });
      return;
    }

    let task = trimmed;
    if (includeContext) {
      const ctx = buildEditorContext();
      if (ctx) {
        task = `${trimmed}\n\n---\nEditor context:\n${ctx}`;
      }
    }

    this.post({ type: "sidecar", state: "starting" });

    try {
      await this.applyPendingSidecarSettings();
      await this.sidecar.ensureStarted();
      this.post({ type: "sidecar", state: "running" });
    } catch (err) {
      this.post({
        type: "sidecar",
        state: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
      this.post({
        type: "error",
        message: `Failed to start Python sidecar: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    let runChatId: string;
    try {
      runChatId = await this.resolveRunChatId(requestedChatId, turnSettings.mode);
      if (!requestedChatId) {
        // Sent from the unsaved composer: its staged attachments belong to
        // the conversation this turn just created, even if the user has
        // navigated elsewhere while the sidecar was starting.
        this.attachments.adopt(undefined, runChatId);
      }
      if (unassignedInputMs > 0) {
        this.humanTiming.timer.addInput(runChatId, unassignedInputMs);
        this.humanTiming.scheduleSave();
      }
    } catch (err) {
      this.post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    // Chat creation and navigation are asynchronous, so re-check ownership
    // after the stable id is known. Concurrent first sends converge here.
    if (retryRevision && (this.chatId !== runChatId || requestedChatId !== runChatId)) return;
    const run = this.runs.start(runChatId);
    if (!run) {
      if (retryRevision) return;
      const queueLength = this.runs.enqueue(runChatId, {
        text: trimmed,
        chatId: runChatId,
        includeContext,
        modelOverride,
        modelRoute: modelRouteOverride ?? this.modelRoutes.get(runChatId),
        settings: turnSettings,
        attachments: queuedAttachments ?? this.claimAttachments(runChatId),
      });
      this.post({
        type: "status",
        message: `Queued (${queueLength})`,
        chatId: runChatId,
      });
      return;
    }
    const signal = run.controller.signal;
    let retryError: string | undefined;
    const userEcho = {
      type: "user_echo",
      text: trimmed,
      chatId: runChatId,
    } as HostToWebview;
    this.liveRunEvents.set(runChatId, [userEcho]);
    this.post({ type: "thread_run_state", chatId: runChatId, running: true });
    this.post(userEcho);

    // Claim this conversation's attachments synchronously with the run slot.
    // Only what was staged in this conversation's own composer is taken — a
    // queued turn draining in the background must never pick up attachments
    // the user is staging in whichever conversation is on screen. A turn that
    // waited in the queue carries the attachments captured when it was queued.
    const claimed = queuedAttachments ?? this.claimAttachments(runChatId);
    const images = claimed.images.map((i) => ({
      data: i.data,
      media_type: i.mediaType,
    }));
    const files = claimed.files.map((f) => ({
      data: f.data,
      media_type: f.mediaType,
      name: f.name,
    }));

    try {
      const settings = await this.gateway
        .getSettings()
        .catch(() => ({}) as Record<string, unknown>);
      const modelRoute = modelRouteOverride ?? this.modelRoutes.get(runChatId);
      if (modelRoute) this.modelRoutes.set(runChatId, modelRoute);
      const model =
        modelRoute?.model ||
        (modelOverride && modelOverride !== "default" ? modelOverride : undefined) ||
        (typeof settings.model === "string" && settings.model
          ? settings.model
          : this.config.model || undefined);
      const newId = await this.gateway.streamChat(
        task,
        runChatId,
        turnSettings.mode,
        {
          signal,
          onEvent: (ev) => {
            if (ev.type === "stranded_interject" && ev.prompts?.length) {
              const prompts = ev.prompts.map((p) => String(p).trim()).filter(Boolean);
              if (prompts.length) {
                // Front of queue — send-now semantics for stranded redirects.
                for (const prompt of [...prompts].reverse()) {
                  this.runs.enqueue(runChatId, {
                    text: prompt,
                    chatId: runChatId,
                    includeContext,
                    modelOverride,
                    modelRoute,
                    settings: turnSettings,
                  }, true);
                }
                const queueLength = this.runs.queued(runChatId).length;
                this.post({
                  type: "status",
                  message: `Queued stranded redirect${prompts.length > 1 ? "s" : ""} (${queueLength})`,
                  chatId: runChatId,
                });
              }
              // Do not post stranded_interject to the webview — it was silently
              // dropped there. Host owns the queue; finally / drainQueueIfIdle
              // starts the next turn.
              return;
            }
            // Tag every event with the originating chatId so the webview
            // can route it to the correct conversation thread.
            if (retryRevision && ev.type === "error") retryError = ev.message;
            const tagged = { ...ev, chatId: runChatId } as HostToWebview;
            this.rememberLiveRunEvent(runChatId, tagged);

            // Interactive events that block the agent must not be silently
            // dropped when the user is viewing a different conversation.
            // Buffer them and notify the webview with a badge instead.
            const isInteractive =
              ev.type === "permission_required" ||
              ev.type === "ask_user_required" ||
              ev.type === "plan_approval_required";
            if (isInteractive && runChatId) {
              // Always buffer. The webview may have switched already while
              // this.chatId still points at the run — without a buffer those
              // prompts are dropped by the stale filter with no recovery.
              const buf = this.pendingInteractions.get(runChatId) || [];
              buf.push(tagged);
              this.pendingInteractions.set(runChatId, buf);
              const reason =
                ev.type === "permission_required" ? "permission" as const
                : ev.type === "ask_user_required" ? "ask" as const
                : "plan_approval" as const;
              // A side-chat run is never the selected tab. Badge its parent
              // so the user can switch back and see the overlay prompt.
              const visibleChatId =
                this.parentChatIdForSideChat(runChatId) ?? runChatId;
              if (visibleChatId !== this.chatId) {
                this.post({ type: "chat_attention", chatId: visibleChatId, reason });
                return;
              }
            }

            if (ev.type === "file_changed" && ev.path) {
              this.rememberTimedFile(runChatId, ev.path);
              this.post(tagged);
              if (
                vscode.workspace
                  .getConfiguration("clawagents")
                  .get<boolean>("autoOpenChangedFiles", false)
              ) {
                this.scheduleAutoOpenChangedFile(ev.path);
              }
              return;
            }
            this.post(tagged);
          },
        },
        model,
        turnSettings.autoApprove,
        turnSettings.interaction,
        turnSettings.caveman,
        turnSettings.goal,
        images,
        files,
        modelRoute,
        retryRevision,
      );
      if (newId) {
        // Completing a background run must never pull the UI away from the
        // conversation the user selected while it was running.
        this.attachments.adopt(runChatId, newId);
        if (this.chatId === runChatId) {
          this.chatId = newId;
          await this.persistLocal(this.persistState());
        }
        await this.refreshChats();
      }
    } catch (err) {
      if (!signal.aborted) {
        const meta = await this.gateway.getChatMeta(runChatId).catch(() => undefined);
        if (meta && Boolean(meta.running)) {
          this.post({
            type: "status",
            message: "Stream reconnecting — syncing turn progress…",
            chatId: runChatId,
          });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          if (retryRevision) retryError = message;
          const errorEvent = {
            type: "error",
            message,
            chatId: runChatId,
          } as HostToWebview;
          this.rememberLiveRunEvent(runChatId, errorEvent);
          this.post(errorEvent);
        }
      }
    } finally {
      this.runs.finish(run);
      await this.applyPendingSidecarSettings();
      this.liveRunEvents.delete(runChatId);
      const meta = !signal.aborted
        ? await this.gateway.getChatMeta(runChatId).catch(() => undefined)
        : undefined;
      if (meta && Boolean(meta.running)) {
        this.watchDetachedChatRun(runChatId);
        return;
      }
      this.post({ type: "thread_run_state", chatId: runChatId, running: false });
      // Reload the committed pair after a retry, including failures and cancellations.
      if (retryRevision && this.chatId === runChatId && !this.runs.isActive(runChatId)) {
        await this.restoreCurrentChat();
        if (retryError && this.chatId === runChatId && !this.runs.isActive(runChatId)) {
          this.post({ type: "status", chatId: runChatId, message: "⚠ " + retryError });
        }
      }
      // A job the turn detached is now unattended: the run's event stream is
      // closed, so polling is the only thing that will notice it finishing.
      void this.refreshJobs();
      // cancelTask owns queue drain while Stop is in flight.
      if (this.runs.isCancelling(runChatId)) {
        return;
      }
      this.drainQueueIfIdle(runChatId);
    }
  }

  /** Start one conversation's next turn when its current run has ended. */
  private drainQueueIfIdle(chatId: string): void {
    if (this.runs.isActive(chatId) || this.runs.isCancelling(chatId) || this.detachedChatPollers?.has(chatId)) {
      return;
    }
    const next = this.runs.dequeue(chatId);
    if (next) {
      void this.runTask(
        next.text,
        next.includeContext,
        next.chatId,
        next.modelOverride,
        next.settings,
        next.modelRoute,
        0,
        next.attachments,
      );
    }
  }

  /** Take everything staged in one conversation's composer and, when that
   *  composer is the one on screen, clear its chips. */
  private claimAttachments(chatId: string): ClaimedAttachments {
    const claimed = this.attachments.claim(chatId);
    if (
      chatId === this.chatId &&
      (claimed.images.length > 0 || claimed.files.length > 0)
    ) {
      this.postImagesPending();
      this.postFilesPending();
    }
    return claimed;
  }

  private getHtml(webview: vscode.Webview): string {
    const dist = path.join(this.context.extensionPath, "webview", "dist");
    const nonce = getNonce();
    let scriptSrc = "";
    let styleSrc: string | undefined;
    const assetsDir = path.join(dist, "assets");
    if (fs.existsSync(assetsDir)) {
      const files = fs.readdirSync(assetsDir);
      const js = files.includes("index.js")
        ? "index.js"
        : files.find((f) => f.endsWith(".js"));
      const css = files.includes("index.css")
        ? "index.css"
        : files.find((f) => f.endsWith(".css"));
      // Bust webview cache: Vite emits stable index.js/index.css names, and
      // retainContextWhenHidden keeps the previous document until reload.
      const bust = (file: string) => {
        const full = path.join(assetsDir, file);
        const ver = this.context.extension.packageJSON?.version || "0";
        const mtime = fs.statSync(full).mtimeMs | 0;
        return webview
          .asWebviewUri(vscode.Uri.file(full))
          .with({ query: `v=${ver}.${mtime}` })
          .toString();
      };
      if (js) {
        scriptSrc = bust(js);
      }
      if (css) {
        styleSrc = bust(css);
      }
    }
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      // webview.cspSource is required for <script src="…">; nonce alone is not enough
      // for module scripts and leaves the CLAWAGENTS tab spinning forever.
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
      `connect-src 'none'`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ClawAgents</title>
  ${styleSrc ? `<link rel="stylesheet" href="${styleSrc}" />` : ""}
</head>
<body>
  <div id="root"></div>
  <script type="module" nonce="${nonce}" src="${scriptSrc}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  return crypto.randomBytes(16).toString("base64url");
}
