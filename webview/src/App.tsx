import type { HarnessOptimizeStatus, SkillUsageStats } from "../../src/protocol";
import { HeaderInfoPanel } from "./HeaderInfoPanel";
import { copyText } from "./clipboard";
import { installThreadReading, type ReadingContext } from "./threadReading";
import { installTranscriptSelection } from "./transcriptSelection";
import { collectDropUris, hasVsCodeUriPayload } from "./dropPaths";
import { modelSupportsEffort, effortOptionsForModel, compatibleEffortForModel, modelRequiresResponsesForTools, compatibleWireApiForModel, modelSupportsFastMode } from "./modelSelection";
import { normalizeEfficiency, efficiencyLabel, type Efficiency } from "../../src/efficiency";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { renderMarkdownToHtml } from "./renderMarkdownHtml";
// Bundle these panels with the entry so opening Settings needs no additional
// script requests through VS Code's webview resource loader.
import { SkillUsageRanking } from "./SkillUsageRanking";
import { HarnessOptimizerPanel } from "./HarnessOptimizerPanel";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import {
  getVsCodeApi,
  post,
  PINNED_CONTEXT_MAX_CHARS,
  PLAN_FEEDBACK_MAX_CHARS,
  type AgentMode,
  type AutoApprove,
  type ChatSummary,
  type ChatGroup,
  type HostToWebview,
  type InteractionStyle,
  type JobSummary,
  type ModelRoute,
  type QueryIndexEntry,
} from "./vscodeApi";
import { parseInlinePathReference } from "../../src/pathReferences";
import { markdownFileReference, markdownUrlTransform } from "./markdownLinks";
import { ADVANCED_RESTORE_FEATURES_AVAILABLE } from "../../src/protocol";
import {
  collectPendingTurnChangedFiles,
  collectTurnChangedFiles,
  isTurnTerminal,
  type ChangedFile,
} from "./changedFiles";
import { estimateCostUsd, formatUsd, type ModelPrice } from "./pricing";
import { contextUsage } from "./contextWindow";
import { ConversationTimeStats } from "./ConversationTimeStats";
import { HumanTimeStats } from "./HumanTimeStats";
import type { ConversationTiming } from "../../src/protocol";
import { checkpointTs, formatCheckpointWhen } from "./formatTime";
import {
  asStringList,
  decideSettingsReply,
  normalizeSettingsForSave,
  settingsPatchMismatches,
  settingsSaveKey,
} from "./settingsSync";
import {
  THREAD_UNREAD_STATE_KEY,
  acknowledgeThreadUnread,
  markThreadUnread,
  readPersistedUnreadThreads,
  retainAvailableUnreadThreads,
  serializeUnreadThreads,
  threadActivity,
  threadActivityLabel,
} from "./threadUnread";
import { ModelRouteCapsule } from "./ModelRouteCapsule";
import { ChangedFilesSummary } from "./ChangedFilesSummary";
import { ToolRunGroup } from "./ToolRunGroup";
import {
  perceivedToolStart,
  timestampMilliseconds,
  type ToolCallItem,
} from "./toolPresentation";

const MODE_HELP = {
  goal:
    "Goal autopilot runs planner → verify → strategist. It prefers start_goal / update_goal for multi-step work.",
  plan:
    "Explore and draft .clawagents/plan.md, then choose Approve, Request changes, or Reject on exit. Plan always uses Ask.",
  act:
    "Execute work. With Ask, unchecked Edit/Execute/Web/Browser actions ask first; with Auto, ask_user is skipped but Auto-approve still applies.",
  ask:
    "Ask (Interactive): ask you when unclear. In Act, unchecked Edit/Execute/Web/Browser actions ask first. Plan always uses Ask.",
  auto:
    "Auto: skip ask_user and decide without clarification in Act. Auto-approve toggles still control Edit/Execute/Web/Browser actions.",
  autoApprove:
    "In Act, enabled categories run without asking; unchecked categories ask first. These toggles still apply when Auto skips ask_user.",
} as const;

// These messages are emitted by one agent run and therefore belong to exactly
// one conversation. Keep the guard centralized so newly handled run events do
// not accidentally leak into a chat opened while the old run is finishing.
const RUN_SCOPED_EVENT_TYPES = new Set<HostToWebview["type"]>([
  "conversation_timing",
  "stranded_interject",
  "status",
  "user_echo",
  "assistant_delta",
  "assistant_reset",
  "assistant_message",
  "tool_started",
  "tool_completed",
  "permission_required",
  "ask_user_required",
  "plan_approval_required",
  "plan_approved",
  "file_changed",
  "usage",
  "compact_progress",
  "checkpoint",
  "done",
  "error",
  "cancelled",
]);

const THREADS_POPOVER_CLOSE_DELAY_MS = 180;


type ChatItem =
  | { kind: "user"; text: string; timestamp?: string; eventIndex?: number }
  | { kind: "assistant"; text: string; timestamp?: string }
  | { kind: "model_change"; text: string }
  | ToolCallItem
  | { kind: "status"; text: string }
  | { kind: "error"; text: string }
  | {
      kind: "file";
      path: string;
      snapshotId?: string;
      snapshotRel?: string;
    }
  | {
      kind: "permission";
      requestId: string;
      tool: string;
      filePath?: string;
      command?: string;
      reason?: string;
      resolved?: boolean;
    }
  | {
      kind: "ask";
      requestId: string;
      question: string;
      secret?: boolean;
      command?: string;
      revealSecret?: boolean;
      draft?: string;
      resolved?: boolean;
      skipped?: boolean;
    }
  | {
      kind: "plan_approval";
      requestId: string;
      planText: string;
      resolved?: "approve" | "request_changes" | "reject";
      /** Feedback composer state. Held here, not in component state, so it
       *  survives the remount that loading older messages causes. */
      feedbackOpen?: boolean;
      feedbackDraft?: string;
      /** Set when the run ended without this request being answered. */
      stale?: boolean;
    };

type NonToolChatItem = Exclude<ChatItem, ToolCallItem>;

type TranscriptBlock =
  | { kind: "item"; item: NonToolChatItem; index: number }
  | {
      kind: "tools";
      calls: ToolCallItem[];
      index: number;
      autoCollapse: boolean;
      perceivedEndAt?: number;
    };

/** Keep transcript semantics independent from the tool-run visual component. */
function groupTranscriptItems(items: ChatItem[], offset = 0): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (item.kind !== "tool") {
      blocks.push({ kind: "item", item, index: offset + index });
      index += 1;
      continue;
    }
    const start = index;
    const calls: ToolCallItem[] = [];
    const changedFiles: Array<{ item: Extract<NonToolChatItem, { kind: "file" }>; index: number }> = [];
    // A successful write emits file_changed immediately after tool_completed.
    // Bridge those events so a write-heavy run still forms one tool path; the
    // file actions are rendered directly after the path with original indexes.
    while (index < items.length && (items[index].kind === "tool" || items[index].kind === "file")) {
      if (items[index].kind === "tool") {
        calls.push(items[index] as ToolCallItem);
      } else {
        changedFiles.push({
          item: items[index] as Extract<NonToolChatItem, { kind: "file" }>,
          index: offset + index,
        });
      }
      index += 1;
    }
    const next = items[index];
    const lastCompletedAt = calls.reduce<number | undefined>(
      (latest, call) => call.completedAt ?? latest,
      undefined,
    );
    const responseStartedAt = next?.kind === "assistant"
      ? timestampMilliseconds(next.timestamp)
      : undefined;
    blocks.push({
      kind: "tools",
      calls,
      index: offset + start,
      autoCollapse:
        next?.kind === "assistant" ||
        next?.kind === "status" ||
        next?.kind === "error",
      // While the group is the latest transcript block, leave this undefined
      // so its clock includes the wait for the assistant's first output.
      perceivedEndAt:
        responseStartedAt ??
        (next && next.kind !== "assistant" ? lastCompletedAt : undefined),
    });
    for (const changedFile of changedFiles) {
      blocks.push({ kind: "item", ...changedFile });
    }
  }
  return blocks;
}

import {
  type Provider,
  PREFERRED_OPENAI_MODEL,
  FALLBACK_PROVIDERS,
  MANTLE_DEFAULT_MODEL,
  BEDROCK_SELECT_IAM,
  BEDROCK_SELECT_MANTLE,
  BEDROCK_SELECT_BAG,
  MAX_LOCAL_ATTACHMENT_BYTES,
  MAX_LOCAL_ATTACHMENTS_PER_PICK,
  LOCAL_IMAGE_TYPES,
  LOCAL_DOCUMENT_TYPES,
  isMantleSettings,
  mantleWireApiForModel,
  providerSelectValue,
  expandBedrockProviderChoices,
  modelsForKeys,
  pickPreferredModel,
  applyKeyFlagsToFallback,
  overlayHostKeyAvailability,
  effectiveProviderLabel,
  defaultModelForProvider,
  META_DEFAULT_BASE_URL,
  GEMMA_DEFAULT_BASE_URL,
  modelFitsProvider,
  isWeakAutoDefaultModel,
  inferProviderForModel,
} from "./providerCatalog";



type SkillsPreview = {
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
  /** name → why the skill can't run here (missing binary/env/OS). */
  unavailable?: Record<string, string>;
  /** name → why the skill was blocked by the content scanner. */
  quarantined?: Record<string, string>;
  /** Loader diagnostics (spec violations, oversized/skipped files). */
  warnings?: string[];
};

type Panel = "chat" | "history" | "settings" | "diagnostics";

type HistorySectionKey = "pinned" | "recent" | "archived" | `group:${string}`;

type HistorySectionsExpanded = Record<string, boolean>;

const DEFAULT_HISTORY_SECTIONS_EXPANDED: HistorySectionsExpanded = {
  pinned: true,
  recent: true,
  archived: false,
};

type ConversationTab = {
  id: string;
  title: string;
  pinned: boolean;
  running?: boolean;
  groupId?: string;
};

type SideChat = {
  parentChatId: string;
  chatId: string;
  title: string;
  mode: AgentMode;
  modelRoute?: ModelRoute;
  items: ChatItem[];
  busy: boolean;
  minimized: boolean;
  /** Composer and frame state stay with this side chat while its parent is hidden. */
  draft: string;
  width?: number;
  height?: number;
  maximized?: boolean;
  /** Vertical position of the minimized side-chat launcher, in viewport pixels. */
  peekY?: number;
};

const MODEL_ROUTE_FIELDS = [
  "reasoning_effort",
  "bedrock_mode",
  "aws_region",
  "aws_profile",
  "wire_api",
] as const;

function modelRouteForSettings(value: Record<string, unknown>): ModelRoute {
  const route: ModelRoute = {
    provider: String(value.provider || "auto").trim().toLowerCase(),
    model: String(value.model || "").trim(),
    reasoning_effort: String(value.reasoning_effort || "").trim().toLowerCase(),
    fast_mode: value.fast_mode === true,
  };
  for (const key of MODEL_ROUTE_FIELDS) {
    if (key === "reasoning_effort") continue;
    const item = value[key];
    if (typeof item === "string" && item.trim()) {
      (route as unknown as Record<string, unknown>)[key] = item.trim();
    }
  }
  return route;
}

function persistedConversationTabs(): ConversationTab[] {
  try {
    const saved = getVsCodeApi().getState() as { conversationTabs?: unknown } | undefined;
    if (!Array.isArray(saved?.conversationTabs)) return [];
    const seen = new Set<string>();
    const tabs: ConversationTab[] = [];
    for (const candidate of saved.conversationTabs) {
      if (!candidate || typeof candidate !== "object") continue;
      const value = candidate as Partial<ConversationTab>;
      const id = typeof value.id === "string" ? value.id.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      tabs.push({
        id,
        title:
          typeof value.title === "string" && value.title.trim()
            ? value.title.trim()
            : id,
        pinned: Boolean(value.pinned),
        running: false,
        groupId: typeof value.groupId === "string" ? value.groupId : undefined,
      });
    }
    return tabs;
  } catch {
    return [];
  }
}

function persistedHistorySectionsExpanded(): HistorySectionsExpanded {
  try {
    const saved = getVsCodeApi().getState() as { historySectionsExpanded?: unknown } | undefined;
    const value = saved?.historySectionsExpanded;
    if (!value || typeof value !== "object") return DEFAULT_HISTORY_SECTIONS_EXPANDED;
    const sections = value as Record<string, unknown>;
    const result: HistorySectionsExpanded = {
      pinned: typeof sections.pinned === "boolean"
        ? sections.pinned
        : DEFAULT_HISTORY_SECTIONS_EXPANDED.pinned,
      recent: typeof sections.recent === "boolean"
        ? sections.recent
        : DEFAULT_HISTORY_SECTIONS_EXPANDED.recent,
      archived: typeof sections.archived === "boolean"
        ? sections.archived
        : DEFAULT_HISTORY_SECTIONS_EXPANDED.archived,
    };
    for (const [key, expanded] of Object.entries(sections)) {
      if (key.startsWith("group:") && typeof expanded === "boolean") result[key] = expanded;
    }
    return result;
  } catch {
    return DEFAULT_HISTORY_SECTIONS_EXPANDED;
  }
}

function persistedThreadSectionsExpanded(): Record<string, boolean> {
  try {
    const saved = getVsCodeApi().getState() as { threadSectionsExpanded?: unknown } | undefined;
    if (!saved?.threadSectionsExpanded || typeof saved.threadSectionsExpanded !== "object") return {};
    return Object.fromEntries(
      Object.entries(saved.threadSectionsExpanded as Record<string, unknown>)
        .filter(([, value]) => typeof value === "boolean"),
    ) as Record<string, boolean>;
  } catch {
    return {};
  }
}

const DISMISSED_JOB_IDS_STATE_KEY = "dismissedBackgroundJobIds";
const MAX_PERSISTED_DISMISSED_JOBS = 200;

function persistedDismissedJobIds(): Set<string> {
  try {
    const saved = getVsCodeApi().getState() as Record<string, unknown> | undefined;
    const value = saved?.[DISMISSED_JOB_IDS_STATE_KEY];
    if (!Array.isArray(value)) return new Set();
    return new Set(
      value
        .filter((jobId): jobId is string => typeof jobId === "string" && Boolean(jobId.trim()))
        .slice(-MAX_PERSISTED_DISMISSED_JOBS),
    );
  } catch {
    return new Set();
  }
}

function reconcileConversationTabs(
  current: ConversationTab[],
  chats: ChatSummary[],
): ConversationTab[] {
  // `chats` is a full snapshot. Drop tabs the backend no longer has, and
  // archived threads so they cannot be re-selected from the strip.
  const summaries = new Map(chats.map((chat) => [chat.id, chat]));
  return current.flatMap((tab) => {
    const summary = summaries.get(tab.id);
    if (!summary || summary.archived) return [];
    return [{
      id: tab.id,
      title: summary.title?.trim() || tab.title || tab.id,
      pinned: Boolean(summary.pinned),
      running: Boolean(summary.running),
      groupId: summary.group_id,
    }];
  });
}

function upsertConversationTab(
  current: ConversationTab[],
  chatId: string,
  chats: ChatSummary[],
  title?: string,
): ConversationTab[] {
  const summary = chats.find((chat) => chat.id === chatId);
  const index = current.findIndex((tab) => tab.id === chatId);
  const previous = index >= 0 ? current[index] : undefined;
  const next: ConversationTab = {
    id: chatId,
    title: title?.trim() || summary?.title?.trim() || previous?.title || chatId,
    pinned: summary?.pinned === undefined ? Boolean(previous?.pinned) : Boolean(summary.pinned),
    running: summary?.running === undefined ? Boolean(previous?.running) : Boolean(summary.running),
    groupId: summary ? summary.group_id : previous?.groupId,
  };
  if (index < 0) return [...current, next];
  const updated = [...current];
  updated[index] = next;
  return updated;
}

const INTERACTIVE_EVENT_TYPES = new Set<HostToWebview["type"]>([
  "permission_required",
  "ask_user_required",
  "plan_approval_required",
]);

/** Assistant output that should mark a thread unread while it is not visible. */
const BACKGROUND_OUTPUT_EVENT_TYPES = new Set<HostToWebview["type"]>([
  "assistant_delta",
  "assistant_message",
]);

function resolvePerm(
  requestId: string,
  decision: "allow_once" | "allow_always" | "deny",
  setItems: Dispatch<SetStateAction<ChatItem[]>>,
) {
  post({ type: "permission", requestId, decision });
  setItems((prev) =>
    prev.map((it) =>
      it.kind === "permission" && it.requestId === requestId ? { ...it, resolved: true } : it,
    ),
  );
}

const NON_SECRET_ASK_RE =
  /(?:\(yes\/no(?:\/\[fingerprint\])?\)|continue connecting|authenticity of host|key fingerprint is)/i;
const SECRET_ASK_RE =
  /\b(?:password|passphrase|secret|api[_\s-]?key|access[_\s-]?token|auth[_\s-]?token|bearer[_\s-]?token|private[_\s-]?key|pin|otp|verification\s+code|two-factor|2fa|sudo\s+password)\b/i;

function isSecretAskItem(item: { question: string; secret?: boolean }): boolean {
  if (typeof item.secret === "boolean") {
    return item.secret;
  }
  const q = (item.question || "").trim();
  if (!q || NON_SECRET_ASK_RE.test(q)) {
    return false;
  }
  return SECRET_ASK_RE.test(q);
}

function isYesNoAskItem(item: { question: string; secret?: boolean }): boolean {
  if (isSecretAskItem(item)) return false;
  return /\(yes\/no/i.test(item.question || "");
}

function resolveAsk(
  requestId: string,
  answer: string,
  skip: boolean,
  setItems: Dispatch<SetStateAction<ChatItem[]>>,
) {
  post({ type: "ask_user_reply", requestId, answer, skip });
  setItems((prev) =>
    prev.map((it) =>
      it.kind === "ask" && it.requestId === requestId
        ? { ...it, draft: "", revealSecret: false, resolved: true, skipped: skip }
        : it,
    ),
  );
}

function resolvePlan(
  requestId: string,
  decision: "approve" | "request_changes" | "reject",
  setItems: Dispatch<SetStateAction<ChatItem[]>>,
  comment?: string,
) {
  post({ type: "plan_approval", requestId, decision, comment });
  // Approve unlocks writes for the rest of the run and switches UI to Act
  // (Grok Build: exit plan → implement).
  if (decision === "approve") {
    post({ type: "set_mode", mode: "auto" });
  }
  setItems((prev) =>
    prev.map((it) =>
      it.kind === "plan_approval" && it.requestId === requestId
        ? { ...it, resolved: decision, feedbackOpen: false }
        : it,
    ),
  );
}

/**
 * Retire approval cards the backend is no longer waiting on.
 *
 * A turn cannot finish while `exit_plan_mode` is genuinely blocked on a
 * decision, so an unanswered card at the end of a run means the request died —
 * the tool timed out, or the run was cancelled. Its buttons would post to a
 * request id the sidecar has already discarded and get a silent 404, which
 * looks identical to a plan that was approved and ignored.
 */
function markStalePlanApprovals(setItems: Dispatch<SetStateAction<ChatItem[]>>) {
  setItems((prev) => {
    let changed = false;
    const next = prev.map((it) => {
      if (it.kind !== "plan_approval" || it.resolved || it.stale) return it;
      changed = true;
      return { ...it, stale: true, feedbackOpen: false };
    });
    return changed ? next : prev;
  });
}


function messageTimestamp(): string {
  return new Date().toISOString();
}

function formatMessageTime(value?: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function formatCompletionStatus(status?: string): string {
  const value = status?.trim();
  if (!value || /^(done|complete|completed)$/i.test(value)) return "Done";
  return `Done · ${value}`;
}

type PinnedContextProps = {
  text: string;
  draft: string;
  allConversations: boolean;
  canSave: boolean;
  editing: boolean;
  onDraft: (value: string) => void;
  onAllConversations: (value: boolean) => void;
  onEdit: () => void;
  onCancel: () => void;
  onSave: () => void;
};

/** Composer affordance for conversation-scoped or opt-in global instructions. */
const PinnedContext = memo(function PinnedContext({
  text,
  draft,
  allConversations,
  canSave,
  editing,
  onDraft,
  onAllConversations,
  onEdit,
  onCancel,
  onSave,
}: PinnedContextProps) {
  const remaining = PINNED_CONTEXT_MAX_CHARS - draft.length;
  return (
    <div
      className={`always-on${text.trim() ? " has-rules" : ""}${editing ? " open" : ""}`}
      onBlur={(event) => {
        if (editing && !event.currentTarget.contains(event.relatedTarget as Node | null)) onCancel();
      }}
    >
      <button
        type="button"
        className="always-on-trigger"
        onClick={onEdit}
        aria-expanded={editing}
        title={text.trim() ? "Edit add-on context" : "Add context for this conversation"}
      >
        <IconPin size={13} />
        <span>
          Add-on context · {allConversations ? "All conversations" : "This conversation"}
        </span>
      </button>
      {editing && (
        <div className="always-on-popover">
          <div className="always-on-head">
            <strong>Add-on context</strong>
            <span className={remaining < 0 ? "pinned-count over" : "pinned-count"}>{remaining} left</span>
          </div>
          <textarea
            className="pinned-input"
            value={draft}
            autoFocus
            rows={4}
            maxLength={PINNED_CONTEXT_MAX_CHARS}
            placeholder={`Sent with every message ${allConversations ? "in every conversation" : "in this conversation"}. For example:\n• Use the .venv at repo root\n• Follow the project instructions`}
            onChange={(e) => onDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.preventDefault(); onCancel(); }
              else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSave(); }
            }}
          />
          <label className="always-on-global-toggle">
            <input
              type="checkbox"
              checked={allConversations}
              onChange={(event) => onAllConversations(event.target.checked)}
            />
            <span>
              <strong>Use in every conversation</strong>
              <small>
                {canSave
                  ? "Off by default. When enabled, this value is shared across the workspace."
                  : "Start a conversation to save locally, or enable this to save workspace-wide."}
              </small>
            </span>
          </label>
          <div className="pinned-actions">
            <button type="button" className="primary tiny" disabled={!canSave} onClick={onSave}>Save</button>
            <button type="button" className="ghost tiny" onClick={onCancel}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
});

type BackgroundJobsProps = {
  jobs: JobSummary[];
  open: boolean;
  detail: (JobSummary & { stdout: string; stderr: string }) | null;
  onToggle: () => void;
  onShow: (jobId: string) => void;
  onStop: (jobId: string) => void;
  onReport: (jobId: string) => void;
  onDismiss: (jobId: string) => void;
  onDismissFinished: () => void;
  onCloseDetail: () => void;
};

const JOB_DETAIL_REFRESH_MS = 3_000;
const JOB_STOP_RETRY_MS = 12_000;

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Detached long-running commands.
 *
 * A command that outlives its foreground wait keeps running with no turn
 * attached to it, so without this the only trace is a job id buried in a tool
 * result. "Send to agent" is the important control: it puts the finished job's
 * output back into the conversation, which is otherwise where the result of a
 * long run goes to die.
 */
const BackgroundJobs = memo(function BackgroundJobs({
  jobs,
  open,
  detail,
  onToggle,
  onShow,
  onStop,
  onReport,
  onDismiss,
  onDismissFinished,
  onCloseDetail,
}: BackgroundJobsProps) {
  const running = jobs.filter((j) => j.running);
  const finished = jobs.filter((j) => !j.running);
  const failed = finished.filter((j) => !j.cancelled && j.exit_code !== 0);
  const [stopping, setStopping] = useState<Set<string>>(() => new Set());
  const onShowRef = useRef(onShow);
  const stopRetryTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    onShowRef.current = onShow;
  }, [onShow]);

  useEffect(() => {
    if (!detail?.running) return;
    const timer = window.setInterval(
      () => onShowRef.current(detail.job_id),
      JOB_DETAIL_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [detail?.job_id, detail?.running]);

  useEffect(() => {
    setStopping((previous) => {
      const stillRunning = new Set(running.map((job) => job.job_id));
      for (const [jobId, timer] of stopRetryTimersRef.current) {
        if (!stillRunning.has(jobId)) {
          window.clearTimeout(timer);
          stopRetryTimersRef.current.delete(jobId);
        }
      }
      const next = new Set([...previous].filter((jobId) => stillRunning.has(jobId)));
      return next.size === previous.size ? previous : next;
    });
  }, [jobs]);

  useEffect(() => () => {
    for (const timer of stopRetryTimersRef.current.values()) window.clearTimeout(timer);
    stopRetryTimersRef.current.clear();
  }, []);

  const requestStop = (jobId: string) => {
    setStopping((previous) => new Set(previous).add(jobId));
    const priorTimer = stopRetryTimersRef.current.get(jobId);
    if (priorTimer != null) window.clearTimeout(priorTimer);
    const timer = window.setTimeout(() => {
      stopRetryTimersRef.current.delete(jobId);
      setStopping((previous) => {
        if (!previous.has(jobId)) return previous;
        const next = new Set(previous);
        next.delete(jobId);
        return next;
      });
    }, JOB_STOP_RETRY_MS);
    stopRetryTimersRef.current.set(jobId, timer);
    onStop(jobId);
  };

  const copyJobOutput = () => {
    if (!detail) return;
    const body = [
      `Command: ${detail.command}`,
      detail.stdout.trim() ? `stdout:\n${detail.stdout.trimEnd()}` : "",
      detail.stderr.trim() ? `stderr:\n${detail.stderr.trimEnd()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    void copyText(body);
  };

  return (
    <div className="banner jobs-banner">
      <div className="jobs-summary-row">
        <button
          type="button"
          className="jobs-summary"
          onClick={onToggle}
          aria-expanded={open}
          title="Background jobs started from this workspace"
        >
          {running.length > 0 ? <span className="dot running" /> : <span className="dot done" />}
          <span>
            {running.length > 0
              ? `${running.length} background job${running.length > 1 ? "s" : ""} running`
              : `${finished.length} background job${finished.length > 1 ? "s" : ""} finished`}
          </span>
          {failed.length > 0 && <span className="fail">{failed.length} failed</span>}
          <span className="jobs-caret">{open ? "▾" : "▸"}</span>
        </button>
        {finished.length > 0 && (
          <button
            type="button"
            className="ghost tiny jobs-clear"
            onClick={onDismissFinished}
            title="Hide all finished jobs from this banner"
          >
            Clear finished
          </button>
        )}
      </div>

      {open && (
        <ul className="jobs-list">
          {jobs.map((job) => (
            <li key={job.job_id} className="jobs-row">
              <span
                className={`dot ${job.running ? "running" : "done"}${
                  !job.running && !job.cancelled && job.exit_code !== 0 ? " fail-dot" : ""
                }`}
              />
              <code className="jobs-cmd" title={job.command}>
                {job.command}
              </code>
              <span className="jobs-meta">
                {job.running
                  ? formatElapsed(job.elapsed_ms)
                  : job.cancelled
                    ? "stopped"
                    : `exit ${job.exit_code}`}
              </span>
              <span className="jobs-row-actions">
                <button type="button" className="ghost tiny" onClick={() => onShow(job.job_id)}>
                  Logs
                </button>
                {job.running ? (
                  <button
                    type="button"
                    className="ghost tiny"
                    disabled={stopping.has(job.job_id)}
                    onClick={() => requestStop(job.job_id)}
                    title="Stop this process; it will be force-killed if it ignores the stop signal"
                  >
                    {stopping.has(job.job_id) ? "Stopping…" : "Stop"}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="ghost tiny"
                      onClick={() => onReport(job.job_id)}
                      title="Put this job's result back into the conversation"
                    >
                      Send to agent
                    </button>
                    <button
                      type="button"
                      className="ghost tiny"
                      onClick={() => onDismiss(job.job_id)}
                      title="Hide this finished job from the banner"
                    >
                      Dismiss
                    </button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {detail && (
        <div className="jobs-detail">
          <div className="jobs-detail-head">
            <code>{detail.command}</code>
            <button
              type="button"
              className="ghost tiny"
              onClick={() => onShow(detail.job_id)}
              title="Refresh status and captured output"
            >
              Refresh
            </button>
            <button
              type="button"
              className="ghost tiny"
              onClick={copyJobOutput}
              disabled={!detail.stdout.trim() && !detail.stderr.trim()}
              title="Copy captured stdout and stderr"
            >
              Copy
            </button>
            <button
              type="button"
              className="ghost tiny"
              onClick={onCloseDetail}
              title="Close logs"
              aria-label="Close logs"
            >
              ✕
            </button>
          </div>
          <div className="jobs-detail-meta">
            <span>
              {detail.running
                ? "Running"
                : detail.cancelled
                  ? "Stopped"
                  : `Exit ${detail.exit_code}`}
            </span>
            <span>{formatElapsed(detail.elapsed_ms)}</span>
            {detail.pid != null && <span>PID {detail.pid}</span>}
            {detail.cwd && <code title={detail.cwd}>{detail.cwd}</code>}
          </div>
          {detail.stdout.trim() && (
            <div className="jobs-log-stream">
              <div className="jobs-log-label">stdout</div>
              <pre className="jobs-output">{detail.stdout.trimEnd()}</pre>
            </div>
          )}
          {detail.stderr.trim() && (
            <div className="jobs-log-stream">
              <div className="jobs-log-label">stderr</div>
              <pre className="jobs-output jobs-stderr">{detail.stderr.trimEnd()}</pre>
            </div>
          )}
          {!detail.stdout.trim() && !detail.stderr.trim() && (
            <div className="jobs-hint">
              {detail.running
                ? "No output captured yet. This view refreshes automatically while the job runs."
                : "This job produced no captured output."}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

type TranscriptItemProps = {
  item: NonToolChatItem;
  changedFiles?: ChangedFile[];
  showStreamingCursor: boolean;
  setItems: Dispatch<SetStateAction<ChatItem[]>>;
  onAskDraftChange: (requestId: string, draft: string) => void;
  onPlanFeedbackChange: (requestId: string, draft: string) => void;
  onPlanFeedbackToggle: (requestId: string, open: boolean) => void;
  onRegenerate?: () => void;
  onUserMessageMount?: (eventIndex: number, element: HTMLDivElement | null) => void;
};

/** Make unambiguous inline-code file references openable without changing agent output. */
const assistantMarkdownComponents: Components = {
  a({ href, children, node: _node, ...props }) {
    const reference = href ? markdownFileReference(href) : undefined;
    return (
      <a {...props} href={href} onClick={reference ? (event) => {
        event.preventDefault();
        post({ type: "open_file", ...reference });
      } : undefined}>
        {children}
      </a>
    );
  },
  table({ children, node: _node, ...props }) {
    return (
      <div className="md-table-scroll">
        <table {...props}>{children}</table>
      </div>
    );
  },
  code({ children, className, node: _node, ...props }) {
    const text = typeof children === "string" ? children : "";
    const reference = !className ? parseInlinePathReference(text) : undefined;
    if (!reference) {
      return <code className={className} {...props}>{children}</code>;
    }
    const target = reference.line ? `${reference.path}:${reference.line}` : reference.path;
    return (
      <button
        type="button"
        className="inline-path-link"
        title={`Open ${target}`}
        onClick={() => post({ type: "open_file", path: reference.path, line: reference.line })}
      >
        <code className={className} {...props}>{children}</code>
      </button>
    );
  },
};

/** Source-like text must stay literal even when it happens to contain Markdown
 * punctuation, such as a comment at the top of an .env file. */
function isVerbatimSourceText(text: string): boolean {
  if (/::[A-Za-z_][A-Za-z0-9_]*/.test(text)) return true;
  const nonEmptyLines = text.split("\n").filter((line) => line.trim());
  return nonEmptyLines.length > 0 && nonEmptyLines.some((line) =>
    /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) &&
    nonEmptyLines.every((line) =>
      /^\s*(?:#.*|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=.*)$/.test(line));
}

/** Keep the composer lightweight: only add a rendered preview when there is
 * actual Markdown syntax to show. */
function hasMarkdownFormatting(text: string): boolean {
  if (isVerbatimSourceText(text)) return false;
  return /(^|\n)\s*(?:#{1,6}\s|[-*+]\s+|\d+[.)]\s+|>|```|\|.*\|)|\*\*[^*]+\*\*|`[^`]+`/.test(text);
}

function shouldCollapsePastedText(text: string): boolean {
  return text.length >= 900 || text.split("\n").length >= 14;
}

/**
 * Convert only clipboard HTML with structure that plain text cannot preserve.
 *
 * Editors frequently put syntax-highlighted source on the clipboard as a
 * sequence of styled spans (and sometimes divs). Treating that HTML as prose
 * corrupts perfectly good `text/plain` source by turning each syntax token
 * into a Markdown block. Plain text is the faithful representation for code,
 * .env files, and ordinary paragraphs; tables, lists, headings, and quotes
 * are the cases where the HTML carries useful structure.
 */
function clipboardHtmlToMarkdown(html: string): string | undefined {
  const document = new DOMParser().parseFromString(html, "text/html");
  if (!document.body.querySelector("h1, h2, h3, h4, h5, h6, ul, ol, table, blockquote")) {
    return undefined;
  }
  return editableMarkdown(document.body) || undefined;
}

/** Convert the small, rendered Markdown subset used by the composer back into
 * Markdown after a direct edit. This keeps tables editable in-place. */
function editableMarkdown(element: HTMLElement): string {
  const inline = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (!(node instanceof HTMLElement)) return "";
    const text = [...node.childNodes].map(inline).join("");
    switch (node.tagName) {
      case "STRONG": case "B": return `**${text}**`;
      case "EM": case "I": return `*${text}*`;
      case "CODE": return `\`${text}\``;
      case "BR": return "  \n";
      case "A": return `[${text}](${node.getAttribute("href") ?? ""})`;
      default: return text;
    }
  };
  const block = (node: Node): string => {
    if (!(node instanceof HTMLElement)) return node.textContent?.trim() ?? "";
    if (node.tagName === "TABLE") {
      const rows = [...node.querySelectorAll("tr")].map((row) =>
        [...row.querySelectorAll(":scope > th, :scope > td")].map((cell) => inline(cell).trim().replaceAll("|", "\\|")),
      );
      if (rows.length === 0) return "";
      const width = Math.max(...rows.map((row) => row.length));
      const asRow = (row: string[]) => `| ${[...row, ...Array(width - row.length).fill("")].join(" | ")} |`;
      return [asRow(rows[0]), asRow(Array(width).fill("---")), ...rows.slice(1).map(asRow)].join("\n");
    }
    if (/^H[1-6]$/.test(node.tagName)) return `${"#".repeat(Number(node.tagName[1]))} ${inline(node).trim()}`;
    if (node.tagName === "PRE") return `\`\`\`\n${node.textContent?.trim() ?? ""}\n\`\`\``;
    if (node.tagName === "BLOCKQUOTE") return `> ${inline(node).trim()}`;
    if (node.tagName === "UL" || node.tagName === "OL") {
      return [...node.children].map((item, index) => `${node.tagName === "OL" ? `${index + 1}.` : "-"} ${inline(item).trim()}`).join("\n");
    }
    if (["BODY", "DIV", "SECTION", "ARTICLE", "MAIN"].includes(node.tagName)) {
      // A syntax-highlighted line is commonly a DIV containing several spans.
      // Those spans are inline content, not individual paragraphs. Group each
      // adjacent inline run before serializing real block children.
      const blockTags = new Set([
        "P", "DIV", "SECTION", "ARTICLE", "MAIN", "H1", "H2", "H3", "H4", "H5", "H6",
        "UL", "OL", "TABLE", "PRE", "BLOCKQUOTE",
      ]);
      const parts: string[] = [];
      let inlineRun = "";
      const flushInlineRun = () => {
        const text = inlineRun.trim();
        if (text) parts.push(text);
        inlineRun = "";
      };
      for (const child of node.childNodes) {
        if (child instanceof HTMLElement && blockTags.has(child.tagName)) {
          flushInlineRun();
          const text = block(child);
          if (text) parts.push(text);
        } else {
          inlineRun += inline(child);
        }
      }
      flushInlineRun();
      return parts.join("\n\n");
    }
    return inline(node).trim();
  };
  return [...element.childNodes]
    .filter((node) => node.nodeType !== Node.TEXT_NODE || node.textContent?.trim())
    .map(block)
    .filter(Boolean)
    .join("\n\n");
}

function renderedMarkdown(markdown: string): string {
  return renderMarkdownToHtml(markdown);
}

function insertRenderedMarkdown(editor: HTMLElement, html: string): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return false;
  range.deleteContents();
  const fragment = range.createContextualFragment(html);
  const last = fragment.lastChild;
  range.insertNode(fragment);
  if (last) {
    range.setStartAfter(last);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return true;
}

/**
 * A rendered fenced code block is a contentEditable <pre>. Browsers keep the
 * caret inside it, so an empty trailing line otherwise has no natural way to
 * become ordinary prose. Delete on that empty line creates a paragraph after
 * the fence and moves the caret there without changing the existing code.
 */
function exitCodeFenceOnEmptyLine(editor: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!range.collapsed || !editor.contains(range.commonAncestorContainer)) return false;

  const startElement = range.startContainer instanceof HTMLElement
    ? range.startContainer
    : range.startContainer.parentElement;
  const codeBlock = startElement?.closest("pre");
  if (!codeBlock || !editor.contains(codeBlock)) return false;

  const before = range.cloneRange();
  before.selectNodeContents(codeBlock);
  before.setEnd(range.startContainer, range.startOffset);
  const after = range.cloneRange();
  after.selectNodeContents(codeBlock);
  after.setStart(range.startContainer, range.startOffset);
  const textBeforeCaret = before.toString();
  const currentLine = textBeforeCaret.slice(textBeforeCaret.lastIndexOf("\n") + 1);
  // Do not steal Delete inside code or on an empty line that still has code
  // below it. A trailing blank line is the explicit exit gesture.
  if (currentLine.trim() || after.toString().trim()) return false;

  const paragraph = document.createElement("p");
  paragraph.append(document.createElement("br"));
  codeBlock.after(paragraph);
  range.setStart(paragraph, 0);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

/**
 * List markers are rendered by the browser, so there is no editable position
 * "before" the first `1.` / `-`. When text is entered at the start of the
 * leading list item, create a real paragraph before the list and place the
 * caret there. This preserves the list and makes that visual position usable.
 */
function moveCaretBeforeLeadingList(editor: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!range.collapsed || !editor.contains(range.commonAncestorContainer)) return false;

  const startElement = range.startContainer instanceof HTMLElement
    ? range.startContainer
    : range.startContainer.parentElement;
  const item = startElement?.closest("li");
  const list = item?.parentElement;
  if (
    !item ||
    !(list instanceof HTMLOListElement || list instanceof HTMLUListElement) ||
    list.parentElement !== editor ||
    list.firstElementChild !== item
  ) return false;

  // Only provide the paragraph-before-list affordance for the first rendered
  // block. Later lists already have a preceding editable block to navigate to.
  const earlierContent = [...editor.childNodes].some((node) =>
    node !== list && (node.nodeType !== Node.TEXT_NODE || Boolean(node.textContent?.trim())) &&
    Boolean(node.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING));
  if (earlierContent) return false;

  const before = range.cloneRange();
  before.selectNodeContents(item);
  before.setEnd(range.startContainer, range.startOffset);
  if (before.toString()) return false;

  const paragraph = document.createElement("p");
  paragraph.append(document.createElement("br"));
  list.before(paragraph);
  range.setStart(paragraph, 0);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

function insertTextAtCaret(editor: HTMLElement, text: string): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!range.collapsed || !editor.contains(range.commonAncestorContainer)) return false;
  const textNode = document.createTextNode(text);
  range.insertNode(textNode);
  range.setStartAfter(textNode);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

type RichMarkdownEditorProps = {
  markdown: string;
  /** Conversation (or other owner) identity. Changing this forces a DOM
   *  resync even if the editor still thinks it is focused. */
  syncKey: string;
  onChange: (markdown: string) => void;
  /** Called when an in-place edit removes the final Markdown construct. */
  onExitToPlain: (text: string) => void;
  onEdit: (text: string) => void;
  onSend: () => void;
  onPasteFiles: (files: File[]) => void;
  /** Only set for a live textarea → rich-editor transition, never a restore. */
  restoreFocus: boolean;
  onFocusRestored: () => void;
};

/** Keep browser-edited DOM outside React reconciliation. React owning the
 * children of a contentEditable node makes Backspace/Delete capable of
 * crashing the entire webview when both try to remove the same node. */
const RichMarkdownEditor = memo(function RichMarkdownEditor({
  markdown,
  syncKey,
  onChange,
  onExitToPlain,
  onEdit,
  onSend,
  onPasteFiles,
  restoreFocus,
  onFocusRestored,
}: RichMarkdownEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef(false);
  const syncKeyRef = useRef(syncKey);
  const lastEditedMarkdownRef = useRef(markdown);
  const [html, setHtml] = useState(() => renderedMarkdown(markdown));

  useEffect(() => {
    const conversationChanged = syncKeyRef.current !== syncKey;
    syncKeyRef.current = syncKey;
    if (conversationChanged) focusedRef.current = false;
    // Skip our own typing echoes, but apply host-inserted paths/context while
    // focused. Otherwise the next input overwrites the unseen insertion.
    if (focusedRef.current && !conversationChanged && markdown === lastEditedMarkdownRef.current) return;
    lastEditedMarkdownRef.current = markdown;
    const next = renderedMarkdown(markdown);
    setHtml(next);
    if (editorRef.current) editorRef.current.innerHTML = next;
  }, [markdown, syncKey]);

  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!restoreFocus || !editor) return;
    // Switching from textarea to contentEditable replaces the focused node.
    // Restore focus synchronously and put the caret after the rendered draft.
    editor.focus({ preventScroll: true });
    focusedRef.current = true;
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    onFocusRestored();
  }, [onFocusRestored, restoreFocus]);

  const syncEditedMarkdown = (next: string) => {
    onEdit(next);
    lastEditedMarkdownRef.current = next;
    if (hasMarkdownFormatting(next)) onChange(next);
    else onExitToPlain(next);
  };

  return (
    <div
      ref={editorRef}
      className="composer-rich-editor md"
      contentEditable
      suppressContentEditableWarning
      dangerouslySetInnerHTML={{ __html: html }}
      onFocus={() => { focusedRef.current = true; }}
      onBlur={(e) => {
        focusedRef.current = false;
        const next = editableMarkdown(e.currentTarget);
        onChange(next);
        setHtml(renderedMarkdown(next));
      }}
      onInput={(e) => syncEditedMarkdown(editableMarkdown(e.currentTarget))}
      onBeforeInput={(e) => {
        const inputType = (e.nativeEvent as InputEvent).inputType;
        // Keydown below handles ordinary keyboard text. beforeinput also
        // covers IME composition, where no printable key is available.
        if (inputType === "insertCompositionText") moveCaretBeforeLeadingList(e.currentTarget);
      }}
      onKeyDown={(e) => {
        if (
          e.key.length === 1 &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.nativeEvent.isComposing &&
          moveCaretBeforeLeadingList(e.currentTarget)
        ) {
          e.preventDefault();
          if (insertTextAtCaret(e.currentTarget, e.key)) syncEditedMarkdown(editableMarkdown(e.currentTarget));
          return;
        }
        if (
          e.key === "Delete" &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.nativeEvent.isComposing &&
          exitCodeFenceOnEmptyLine(e.currentTarget)
        ) {
          e.preventDefault();
          syncEditedMarkdown(editableMarkdown(e.currentTarget));
          return;
        }
        if (
          e.key === "Enter" &&
          (e.metaKey || e.ctrlKey) &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing
        ) {
          e.preventDefault();
          onSend();
        }
      }}
      onPaste={(e) => {
        const files = collectTransferFiles(e.clipboardData);
        if (files.length > 0) {
          e.preventDefault();
          onPasteFiles(files);
          return;
        }
        const plainText = e.clipboardData.getData("text/plain");
        const richText = clipboardHtmlToMarkdown(e.clipboardData.getData("text/html"));
        const pastedText = hasMarkdownFormatting(plainText) ? plainText : richText ?? plainText;
        if (!pastedText) return;
        e.preventDefault();
        if (insertRenderedMarkdown(e.currentTarget, renderedMarkdown(pastedText))) {
          syncEditedMarkdown(editableMarkdown(e.currentTarget));
        }
      }}
      aria-label="Rich Markdown editor"
    />
  );
});

function CopyMessageButton({ text }: { text: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const copied = copyState === "copied";
  const resetTimer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);

  const handleCopy = useCallback(async () => {
    setCopyState("copying");
    setCopyState(await copyText(text) ? "copied" : "failed");
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => {
      setCopyState("idle");
      resetTimer.current = undefined;
    }, 2_500);
  }, [text]);

  return (
    <button
      type="button"
      className={`copy-message${copied ? " copied" : ""}`}
      disabled={copyState === "copying"}
      title={copied ? "Copied" : copyState === "failed" ? "Copy failed — try again" : "Copy message"}
      aria-label={copied ? "Message copied" : copyState === "failed" ? "Copy failed — try again" : "Copy message"}
      onClick={() => void handleCopy()}
    >
      {copied ? <IconCheck /> : copyState === "failed" ? <span role="status">!</span> : <IconCopy />}
    </button>
  );
}

/**
 * Keep very long sent Markdown readable without allowing one prompt to take
 * over the transcript.  The overflow check uses the rendered height, so it
 * also catches a single long paragraph that wraps to many lines.
 */
const CollapsibleUserMessage = memo(function CollapsibleUserMessage({ text }: { text: string }) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [isLong, setIsLong] = useState(false);
  const [isMeasured, setIsMeasured] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    setExpanded(false);
    setIsLong(content.scrollHeight > content.clientHeight + 1);
    setIsMeasured(true);
  }, [text]);

  const preview = !isMeasured || (isLong && !expanded);

  return (
    <div className={`user-message${isLong ? " has-overflow" : ""}${expanded ? " is-expanded" : ""}`}>
      <div ref={contentRef} className={`user-text${preview ? " is-preview" : ""}`}>
        <div className="md">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={assistantMarkdownComponents} urlTransform={markdownUrlTransform}>
            {text}
          </ReactMarkdown>
        </div>
      </div>
      {isLong && (
        <button
          type="button"
          className="user-message-expander"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Collapse message" : "Show full message"}
        </button>
      )}
      <CopyMessageButton text={text} />
    </div>
  );
});

const TranscriptItem = memo(function TranscriptItem({
  item,
  changedFiles,
  showStreamingCursor,
  setItems,
  onAskDraftChange,
  onPlanFeedbackChange,
  onPlanFeedbackToggle,
  onRegenerate,
  onUserMessageMount,
}: TranscriptItemProps) {
  // File events are presented by the turn-level ChangedFilesSummary. Keeping
  // the raw rows as well creates a long duplicate list in write-heavy turns.
  if (item.kind === "file") return null;
  const time = item.kind === "user" ? formatMessageTime(item.timestamp) : undefined;
  return (
    <div
      className={`item item-${item.kind}`}
      ref={item.kind === "user" && item.eventIndex !== undefined
        ? (element) => onUserMessageMount?.(item.eventIndex!, element)
        : undefined}
      data-query-event-index={item.kind === "user" ? item.eventIndex : undefined}
    >
      {item.kind === "user" && (
        <>
          {time && <time className="message-time" dateTime={item.timestamp}>{time}</time>}
          <CollapsibleUserMessage text={item.text} />
        </>
      )}
      {item.kind === "assistant" && (
        <>
          <div className="assistant-message">
            <div className="md">
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={assistantMarkdownComponents} urlTransform={markdownUrlTransform}>
                {item.text}
              </ReactMarkdown>
              {showStreamingCursor && <span className="cursor" />}
            </div>
            <CopyMessageButton text={item.text} />
            {onRegenerate && (
              <button type="button" className="copy-message regenerate-message" title="Regenerate reply" aria-label="Regenerate reply" onClick={onRegenerate}>↻</button>
            )}
          </div>
        </>
      )}
      {item.kind === "permission" && (
        <div className="permission">
          <div className="label">Permission required</div>
          <div className="perm-body">
            <strong>{item.tool}</strong>
            {item.filePath && (
              <>
                {" · "}
                <button
                  type="button"
                  className="linkish"
                  onClick={() => post({ type: "open_file", path: item.filePath! })}
                >
                  {item.filePath}
                </button>
              </>
            )}
            {item.command && <pre className="tool-body">{item.command}</pre>}
            {item.reason && <div className="muted">{item.reason}</div>}
          </div>
          {!item.resolved && (
            <div className="perm-actions">
              <button
                type="button"
                className="primary"
                onClick={() => resolvePerm(item.requestId, "allow_once", setItems)}
              >
                Allow once
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => resolvePerm(item.requestId, "allow_always", setItems)}
              >
                Always
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => resolvePerm(item.requestId, "deny", setItems)}
              >
                Deny
              </button>
            </div>
          )}
        </div>
      )}
      {item.kind === "plan_approval" && (
        <div className={`permission plan-approval${item.resolved ? " is-resolved" : item.stale ? " is-stale" : " is-pending"}`}>
          <div className="plan-approval-header">
            <div className="plan-heading">
              <div className="label">Plan review</div>
              <div className="plan-title">Proposed implementation plan</div>
            </div>
            <div className="plan-header-actions">
              <span className={`plan-status ${item.resolved || (item.stale ? "stale" : "pending")}`}>
                {item.resolved === "approve"
                  ? "Approved"
                  : item.resolved === "request_changes"
                    ? "Changes requested"
                    : item.resolved === "reject"
                      ? "Rejected"
                      : item.stale
                        ? "No longer active"
                        : "Awaiting decision"}
              </span>
              <CopyMessageButton text={(item.planText || "").trim()} />
            </div>
          </div>
          <div className="perm-body plan-document-shell">
            {(item.planText || "").trim() ? (
              <div className="md plan-document">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={assistantMarkdownComponents} urlTransform={markdownUrlTransform}>
                  {item.planText.trim()}
                </ReactMarkdown>
              </div>
            ) : (
              <div className="plan-empty">No plan content was provided.</div>
            )}
          </div>
          {item.resolved ? (
            <div className="plan-resolution" role="status">
              {item.resolved === "approve"
                ? "This plan was approved and the run may continue in Act."
                : item.resolved === "request_changes"
                  ? "Feedback was sent. The run remains in Plan while the proposal is revised."
                  : "This plan was rejected and will not be implemented."}
            </div>
          ) : item.stale ? (
            <div className="plan-resolution" role="status">
              This request is no longer waiting for an answer — the run ended
              first. Send a message to pick the plan back up.
            </div>
          ) : item.feedbackOpen ? (
            <div className="plan-feedback">
              <label className="plan-feedback-label" htmlFor={`pf-${item.requestId}`}>
                What should change before this runs?
              </label>
              <textarea
                id={`pf-${item.requestId}`}
                className="ask-input plan-feedback-input"
                rows={4}
                autoFocus
                maxLength={PLAN_FEEDBACK_MAX_CHARS}
                value={item.feedbackDraft || ""}
                placeholder={
                  "The plan comes back revised — you're not editing it here.\n"
                  + "• Use the existing .venv, don't create one\n"
                  + "• Drop step 3, that table is already validated\n"
                  + "• Confirm the cohort count before extracting"
                }
                onChange={(e) => onPlanFeedbackChange(item.requestId, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    onPlanFeedbackToggle(item.requestId, false);
                  } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    if (item.feedbackDraft?.trim()) {
                      resolvePlan(
                        item.requestId,
                        "request_changes",
                        setItems,
                        item.feedbackDraft.trim(),
                      );
                    }
                  }
                }}
              />
              <div className="perm-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={!item.feedbackDraft?.trim()}
                  onClick={() =>
                    resolvePlan(
                      item.requestId,
                      "request_changes",
                      setItems,
                      (item.feedbackDraft || "").trim(),
                    )
                  }
                >
                  Send feedback
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => onPlanFeedbackToggle(item.requestId, false)}
                >
                  Cancel
                </button>
                <span className="plan-feedback-hint">
                  ⌘/Ctrl+Enter sends · Esc closes · stays in plan mode
                </span>
              </div>
            </div>
          ) : (
            <div className="perm-actions">
              <button
                type="button"
                className="primary"
                onClick={() => resolvePlan(item.requestId, "approve", setItems)}
              >
                Approve
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => onPlanFeedbackToggle(item.requestId, true)}
              >
                Request changes
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => resolvePlan(item.requestId, "reject", setItems)}
              >
                Reject
              </button>
            </div>
          )}
        </div>
      )}
      {item.kind === "ask" && (() => {
        const isSecret = isSecretAskItem(item);
        const isYesNo = isYesNoAskItem(item);
        const labelText = isSecret
          ? item.command
            ? "🔒 Terminal password required"
            : "🔒 Password / secret required"
          : item.command
            ? "Terminal input required"
            : "Agent asks";
        return (
          <div className={isSecret ? "permission ask-user ask-secret" : "permission ask-user"}>
            <div className="label">{labelText}</div>
            {item.command && <pre className="cmd">{item.command}</pre>}
            <div className="perm-body">{item.question}</div>
            {!item.resolved ? (
              <>
                {isSecret ? (
                  <>
                    <div className="ask-secret-row">
                      <input
                        type={item.revealSecret ? "text" : "password"}
                        className="ask-input ask-secret-input"
                        autoFocus
                        autoComplete="off"
                        spellCheck={false}
                        value={item.draft || ""}
                        placeholder="Enter password or secret… (Enter to submit)"
                        onChange={(e) => onAskDraftChange(item.requestId, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && (item.draft ?? "").length > 0) {
                            e.preventDefault();
                            resolveAsk(item.requestId, item.draft || "", false, setItems);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            resolveAsk(item.requestId, "", true, setItems);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="ghost ask-reveal-btn"
                        onClick={() =>
                          setItems((prev) =>
                            prev.map((it) =>
                              it.kind === "ask" && it.requestId === item.requestId
                                ? { ...it, revealSecret: !it.revealSecret }
                                : it,
                            ),
                          )
                        }
                      >
                        {item.revealSecret ? "Hide" : "Show"}
                      </button>
                    </div>
                    <div className="muted tiny ask-secret-note">
                      Sent directly to the local process — never shared with the model or saved in chat logs.
                    </div>
                  </>
                ) : (
                  <textarea
                    className="ask-input"
                    rows={3}
                    autoFocus
                    value={item.draft || ""}
                    placeholder="Type your answer… (Enter to send, Shift+Enter for newline)"
                    onChange={(e) => onAskDraftChange(item.requestId, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && item.draft?.trim()) {
                        e.preventDefault();
                        resolveAsk(item.requestId, item.draft || "", false, setItems);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        resolveAsk(item.requestId, "", true, setItems);
                      }
                    }}
                  />
                )}
                <div className="perm-actions">
                  {isYesNo && (
                    <>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => resolveAsk(item.requestId, "yes", false, setItems)}
                      >
                        Yes
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => resolveAsk(item.requestId, "no", false, setItems)}
                      >
                        No
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="primary"
                    disabled={isSecret ? !(item.draft ?? "").length : !item.draft?.trim()}
                    onClick={() => resolveAsk(item.requestId, item.draft || "", false, setItems)}
                  >
                    {isSecret ? "Submit" : "Reply"}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => resolveAsk(item.requestId, "", true, setItems)}
                  >
                    {isSecret ? "Cancel" : "Skip"}
                  </button>
                </div>
              </>
            ) : (
              <div className="muted tiny">
                {item.skipped
                  ? "Cancelled"
                  : isSecret
                    ? "Password submitted (hidden)"
                    : "Answered"}
              </div>
            )}
          </div>
        );
      })()}
      {item.kind === "status" && (
        <>
          {changedFiles?.length ? <ChangedFilesSummary files={changedFiles} /> : null}
          <div className="status">{item.text}</div>
        </>
      )}
      {item.kind === "model_change" && (
        <div className="model-change" role="status">
          <span className="model-change-rule" aria-hidden="true" />
          <span className="model-change-text"><span aria-hidden="true">◇</span> {item.text}</span>
          <span className="model-change-rule" aria-hidden="true" />
        </div>
      )}
      {item.kind === "error" && (
        <>
          {changedFiles?.length ? <ChangedFilesSummary files={changedFiles} /> : null}
          <div className="error">{item.text}</div>
        </>
      )}
    </div>
  );
});

/** Cap DOM nodes for long transcripts; "Show more" expands the window. */
const TRANSCRIPT_RENDER_CHUNK = 120;

function SideChatOverlay({
  sideChat,
  hasApiKey,
  setItems,
  onSend,
  onClose,
  onMinimize,
  onPeekYChange,
  onDraftChange,
  onResize,
  onToggleMaximized,
}: {
  sideChat: SideChat;
  hasApiKey: boolean;
  setItems: Dispatch<SetStateAction<ChatItem[]>>;
  onSend: (text: string) => void;
  onClose: () => void;
  onMinimize: () => void;
  onPeekYChange: (y: number) => void;
  onDraftChange: (draft: string) => void;
  onResize: (width: number, height: number) => void;
  onToggleMaximized: () => void;
}) {
  const sideChatBottomRef = useRef<HTMLDivElement>(null);
  const peekDragRef = useRef<{
    pointerId: number;
    startPointerY: number;
    startTop: number;
    moved: boolean;
  } | null>(null);
  const suppressPeekClickRef = useRef(false);
  const resizeDragRef = useRef<{
    pointerId: number;
    startPointerX: number;
    startPointerY: number;
    startWidth: number;
    startHeight: number;
  } | null>(null);

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || sideChat.maximized) return;
    const frame = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!frame) return;
    event.preventDefault();
    resizeDragRef.current = {
      pointerId: event.pointerId,
      startPointerX: event.clientX,
      startPointerY: event.clientY,
      startWidth: frame.width,
      startHeight: frame.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const maxWidth = Math.max(1, window.innerWidth - 24);
    const maxHeight = Math.max(1, window.innerHeight - 24);
    const minWidth = Math.min(280, maxWidth);
    const minHeight = Math.min(260, maxHeight);
    const width = Math.max(
      minWidth,
      Math.min(maxWidth, drag.startWidth - (event.clientX - drag.startPointerX)),
    );
    const height = Math.max(
      minHeight,
      Math.min(maxHeight, drag.startHeight - (event.clientY - drag.startPointerY)),
    );
    onResize(Math.round(width), Math.round(height));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    resizeDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const beginPeekDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    peekDragRef.current = {
      pointerId: event.pointerId,
      startPointerY: event.clientY,
      startTop: event.currentTarget.getBoundingClientRect().top,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const movePeekDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = peekDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = event.clientY - drag.startPointerY;
    if (Math.abs(delta) > 3) drag.moved = true;
    const maxTop = Math.max(8, window.innerHeight - 44);
    onPeekYChange(Math.max(8, Math.min(maxTop, drag.startTop + delta)));
  };

  const endPeekDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = peekDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    suppressPeekClickRef.current = drag.moved;
    peekDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  useEffect(() => {
    if (sideChat.minimized) return;
    const frame = window.requestAnimationFrame(() => {
      sideChatBottomRef.current?.scrollIntoView({ block: "end" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [sideChat.chatId, sideChat.items.length, sideChat.minimized]);

  useEffect(() => {
    if (sideChat.minimized) return;
    const collapseWhenLeaving = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest(".side-chat")) onMinimize();
    };
    window.addEventListener("pointerdown", collapseWhenLeaving);
    return () => window.removeEventListener("pointerdown", collapseWhenLeaving);
  }, [onMinimize, sideChat.minimized]);

  if (sideChat.minimized) {
    return (
      <button
        type="button"
        className="side-chat-peek"
        style={sideChat.peekY == null ? undefined : { top: sideChat.peekY, bottom: "auto" }}
        onPointerDown={beginPeekDrag}
        onPointerMove={movePeekDrag}
        onPointerUp={endPeekDrag}
        onPointerCancel={endPeekDrag}
        onClick={() => {
          if (suppressPeekClickRef.current) {
            suppressPeekClickRef.current = false;
            return;
          }
          onMinimize();
        }}
        title="Drag vertically · click to expand side chat"
        aria-label="Expand side chat"
        data-tooltip="Side chat"
      >
        <IconMessageCirclePlus size={17} />
      </button>
    );
  }
  const submit = () => {
    const text = sideChat.draft.trim();
    if (!text || sideChat.busy || !hasApiKey) return;
    onDraftChange("");
    onSend(text);
  };
  const pendingChangedFiles = collectPendingTurnChangedFiles(sideChat.items);
  return (
    <aside
      className={`side-chat${sideChat.maximized ? " maximized" : ""}`}
      style={sideChat.maximized ? undefined : { width: sideChat.width, height: sideChat.height }}
      aria-label={`Side chat for ${sideChat.title}`}
    >
      <div
        className="side-chat-resize-handle"
        role="separator"
        aria-label="Resize side chat"
        title="Drag to resize side chat"
        onPointerDown={beginResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
      />
      <header className="side-chat-head">
        <span title={sideChat.title}><IconFork size={14} /> Side chat</span>
        <div>
          <button
            type="button"
            className="ghost tiny"
            onClick={onToggleMaximized}
            title={sideChat.maximized ? "Restore side chat size" : "Maximize side chat"}
            aria-label={sideChat.maximized ? "Restore side chat size" : "Maximize side chat"}
          >
            {sideChat.maximized ? "❐" : "□"}
          </button>
          <button type="button" className="ghost tiny" onClick={onMinimize} title="Minimize side chat">—</button>
          <button type="button" className="ghost tiny" onClick={onClose} title="Close and delete side chat">✕</button>
        </div>
      </header>
      <div className="side-chat-messages">
        {groupTranscriptItems(sideChat.items).map((block) => {
          if (block.kind === "tools") {
            return (
              <ToolRunGroup
                key={`tools-${block.index}-${block.calls[0]?.id || "run"}`}
                calls={block.calls}
                autoCollapse={block.autoCollapse}
                perceivedEndAt={block.perceivedEndAt}
                onOpenFile={(path) => post({ type: "open_file", path })}
              />
            );
          }
          const { item, index } = block;
          const terminalText = item.kind === "status" || item.kind === "error" ? item.text : undefined;
          const changedFiles = isTurnTerminal(item.kind, terminalText)
            ? collectTurnChangedFiles(sideChat.items, index)
            : undefined;
          return (
            <TranscriptItem
              key={index}
              item={item}
              changedFiles={changedFiles}
              setItems={setItems}
              onAskDraftChange={(requestId, value) => setItems((current) =>
                current.map((candidate) => candidate.kind === "ask" && candidate.requestId === requestId
                  ? { ...candidate, draft: value }
                  : candidate))}
              onPlanFeedbackChange={(requestId, value) => setItems((current) =>
                current.map((candidate) => candidate.kind === "plan_approval" && candidate.requestId === requestId
                  ? { ...candidate, feedbackDraft: value }
                  : candidate))}
              onPlanFeedbackToggle={(requestId, open) => setItems((current) =>
                current.map((candidate) => candidate.kind === "plan_approval" && candidate.requestId === requestId
                  ? { ...candidate, feedbackOpen: open }
                  : candidate))}
              showStreamingCursor={sideChat.busy && index === sideChat.items.length - 1 && item.kind === "assistant"}
            />
          );
        })}
        {pendingChangedFiles.length > 0 && (
          <ChangedFilesSummary files={pendingChangedFiles} />
        )}
        <div ref={sideChatBottomRef} />
      </div>
      <div className="side-chat-compose">
        <div className="side-chat-compose-shell">
          <textarea
            rows={2}
            value={sideChat.draft}
            disabled={sideChat.busy || !hasApiKey}
            placeholder={hasApiKey ? "Ask the fork…" : "Add a provider API key first"}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="side-chat-compose-actions">
            <button
              type="button"
              className="icon-btn primary send"
              title={sideChat.busy ? "Working…" : "Send (Enter)"}
              aria-label={sideChat.busy ? "Working" : "Send"}
              disabled={!sideChat.draft.trim() || sideChat.busy || !hasApiKey}
              onClick={submit}
            >
              {sideChat.busy ? <IconSpinner /> : <IconSend />}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

export function App() {
  useEffect(() => installTranscriptSelection(document), []);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [queryIndex, setQueryIndex] = useState<QueryIndexEntry[]>([]);
  const [activeQueryEventIndex, setActiveQueryEventIndex] = useState<number>();
  const [hoveredQueryPosition, setHoveredQueryPosition] = useState<number>();
  const [pendingQueryJump, setPendingQueryJump] = useState<QueryIndexEntry>();
  /** How many trailing items to mount (virtualization window). */
  const [renderWindow, setRenderWindow] = useState(TRANSCRIPT_RENDER_CHUNK);
  const pageRef = useRef({ pageGeneration: 0, before: 0 });
  const [eventsHasMore, setEventsHasMore] = useState(false);
  const [draft, setDraft] = useState("");
  const [composerPreviewCollapsed, setComposerPreviewCollapsed] = useState(false);
  const [pendingImages, setPendingImages] = useState<Array<{ id: string; name: string }>>([]);
  const [pendingFiles, setPendingFiles] = useState<Array<{ id: string; name: string }>>([]);
  const [workspace, setWorkspace] = useState<string | undefined>();
  const [model, setModel] = useState("default");
  const [mode, setMode] = useState<AgentMode>("auto");
  const [interaction, setInteraction] = useState<InteractionStyle>("interactive");
  const [autoApprove, setAutoApprove] = useState<AutoApprove>({
    edit: true,
    execute: true,
    ctx: false,
    web: false,
    browser: false,
  });
  const [caveman, setCaveman] = useState(true);
  const [goalMode, setGoalMode] = useState(false);
  const [autoApproveOpen, setAutoApproveOpen] = useState(false);
  const [includeContext, setIncludeContext] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [contextMenuPinned, setContextMenuPinned] = useState(false);
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false);
  const [conversationMenuPinned, setConversationMenuPinned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [conversationTiming, setConversationTiming] = useState<ConversationTiming>();
  const [infoOpen, setInfoOpen] = useState(false);
  const [humanTimingEnabled, setHumanTimingEnabled] = useState(true);
  const humanTimingEnabledRef = useRef(true);
  const [readingRequest, setReadingRequest] = useState<{ chatId: string }>();
  const inputPulse = useRef<{ chatId?: string; at: number }>();
  const endHumanInput = useCallback(() => {
    inputPulse.current = undefined;
    post({ type: "human_input", active: false });
  }, []);
  const recordHumanInput = useCallback((text: string, chatId?: string) => {
    if (!humanTimingEnabledRef.current) return;
    if (!text) {
      endHumanInput();
      return;
    }
    const now = performance.now();
    const previous = inputPulse.current;
    if (previous && previous.chatId === chatId && now - previous.at < 1000) return;
    inputPulse.current = { chatId, at: now };
    post({ type: "human_input", active: true, chatId });
  }, [endHumanInput]);
  useEffect(() => {
    const focus = () => post({ type: "human_view_focus", focused: document.hasFocus() && !document.hidden });
    const blur = () => {
      inputPulse.current = undefined;
      setReadingRequest(undefined);
      post({ type: "human_view_focus", focused: false });
    };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", documentFocus);
    function documentFocus() {
      if (document.hidden) blur();
      else focus();
    }
    focus();
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", documentFocus);
    };
  }, []);
  const [hasApiKey, setHasApiKey] = useState(true);
  const [hasTavilyKey, setHasTavilyKey] = useState(false);
  const [hasBedrockKey, setHasBedrockKey] = useState(false);
  const [hasAwsCreds, setHasAwsCreds] = useState(false);
  const [hasOpenAIKey, setHasOpenAIKey] = useState(false);
  const [hasAnthropicKey, setHasAnthropicKey] = useState(false);
  const [hasGeminiKey, setHasGeminiKey] = useState(false);
  const [hasXaiKey, setHasXaiKey] = useState(false);
  /** Host has reported key flags at least once — preferred-model fill waits on this. */
  const [providerKeysHydrated, setProviderKeysHydrated] = useState(false);
  // Typed graph path is held locally and only committed on blur/Enter: the
  // settings autosave debounce fires a *blocking* modal for external paths,
  // so committing per keystroke stacks one modal per 500ms pause.
  const [graphPathDraft, setGraphPathDraft] = useState<string | null>(null);
  const [providerKeyDraft, setProviderKeyDraft] = useState("");
  const [localGemmaStatus, setLocalGemmaStatus] = useState<{ phase: string; message: string; endpoint?: string }>({ phase: "idle", message: "Runtime and model are installed only when you choose Set up locally." });
  const [providerSetupMsg, setProviderSetupMsg] = useState("");
  const [sidecar, setSidecar] = useState<"stopped" | "starting" | "running" | "error">(
    "stopped",
  );
  const [sidecarDetail, setSidecarDetail] = useState<string | undefined>();
  const [chatId, setChatId] = useState<string | undefined>();
  const chatIdRef = useRef<string | undefined>();
  const transcriptLoadingRef = useRef(false);
  /** Draft ownership is cleared while a different conversation is loading,
   *  so the old text cannot be persisted under the newly selected chat ID. */
  const draftOwnerRef = useRef<string | undefined>();
  /** Owner stashed by beginDraftHandoff so a failed fork/new/select can resume persist. */
  const draftOwnerBeforeNavRef = useRef<string | undefined>();
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [chatGroups, setChatGroups] = useState<ChatGroup[]>([]);
  const [chatGroupsHydrated, setChatGroupsHydrated] = useState(false);
  const [sideChats, setSideChats] = useState<Record<string, SideChat>>({});
  const sideChatsRef = useRef<Record<string, SideChat>>({});
  const sideChat = chatId ? sideChats[chatId] ?? null : null;
  const [historyQuery, setHistoryQuery] = useState("");
  const [historySearching, setHistorySearching] = useState(false);
  const [historySectionsExpanded, setHistorySectionsExpanded] =
    useState<HistorySectionsExpanded>(persistedHistorySectionsExpanded);
  const [openChatMenuId, setOpenChatMenuId] = useState<string | undefined>();
  const [renamingChatId, setRenamingChatId] = useState<string | undefined>();
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingDeleteChatId, setPendingDeleteChatId] = useState<string | undefined>();
  const [historySelectionMode, setHistorySelectionMode] = useState(false);
  const [selectedChatIds, setSelectedChatIds] = useState<Set<string>>(() => new Set());
  const [selectionAnchorChatId, setSelectionAnchorChatId] = useState<string | undefined>();
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [openGroupMenuId, setOpenGroupMenuId] = useState<string | undefined>();
  /** Conversations with pending interactive prompts (permission / ask / plan approval). */
  const [chatAttention, setChatAttention] = useState<Map<string, string>>(new Map());
  /** Persisted webview-local unread state. Entering a visible thread acknowledges it. */
  const [unreadChatIds, setUnreadChatIds] = useState<Set<string>>(() =>
    readPersistedUnreadThreads(getVsCodeApi().getState()),
  );
  const [openConversationTabs, setOpenConversationTabs] = useState<ConversationTab[]>(
    persistedConversationTabs,
  );
  const [threadSectionsExpanded, setThreadSectionsExpanded] = useState<Record<string, boolean>>(
    persistedThreadSectionsExpanded,
  );
  const [threadsPopoverOpen, setThreadsPopoverOpen] = useState(false);
  const [threadsPopoverPinned, setThreadsPopoverPinned] = useState(false);
  const threadsTriggerRef = useRef<HTMLButtonElement>(null);
  const threadsPopoverCloseTimerRef = useRef<number | undefined>(undefined);
  const [threadsPopoverPosition, setThreadsPopoverPosition] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const cancelThreadsPopoverClose = useCallback(() => {
    if (threadsPopoverCloseTimerRef.current !== undefined) {
      window.clearTimeout(threadsPopoverCloseTimerRef.current);
      threadsPopoverCloseTimerRef.current = undefined;
    }
  }, []);
  const openThreadsPopover = useCallback(() => {
    cancelThreadsPopoverClose();
    setThreadsPopoverOpen(true);
  }, [cancelThreadsPopoverClose]);
  const scheduleThreadsPopoverClose = useCallback(() => {
    if (threadsPopoverPinned) return;
    cancelThreadsPopoverClose();
    threadsPopoverCloseTimerRef.current = window.setTimeout(() => {
      threadsPopoverCloseTimerRef.current = undefined;
      setThreadsPopoverOpen(false);
    }, THREADS_POPOVER_CLOSE_DELAY_MS);
  }, [cancelThreadsPopoverClose, threadsPopoverPinned]);
  const [panel, setPanel] = useState<Panel>("chat");
  const panelRef = useRef<Panel>("chat");
  const [forkNotice, setForkNotice] = useState<{ title: string; chatId: string } | null>(null);
  const pendingForkRef = useRef(false);
  /** New chat does not know the created id yet; restore may legally change chatId. */
  const pendingNewChatRef = useRef(false);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [threadModelRoute, setThreadModelRoute] = useState<ModelRoute | null>(null);
  const threadModelRouteRef = useRef<ModelRoute | null>(null);
  const [skillsPreview, setSkillsPreview] = useState<SkillsPreview | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [diagnostics, setDiagnostics] = useState<unknown>();
  const [graphifyStatus, setGraphifyStatus] = useState<Record<string, unknown> | null>(
    null,
  );
  const [stats, setStats] = useState<unknown>();
  const [skillUsage, setSkillUsage] = useState<SkillUsageStats | null>(null);
  const [harnessOptimizeStatus, setHarnessOptimizeStatus] =
    useState<HarnessOptimizeStatus | null>(null);
  useEffect(() => {
    if (panel === "settings") {
      post({ type: "load_skill_usage" });
      post({ type: "load_harness_optimize" });
    }
  }, [panel]);
  const [usage, setUsage] = useState<{
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    efficiency?: Efficiency;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
    lastInputTokens?: number;
    requestCount?: number;
    maxInputTokens?: number;
    longContextRequestCount?: number;
    nextPromptEstTokens?: number;
    runCostUsd?: number;
    ttftMs?: number;
    avgTtftMs?: number;
    decodeTps?: number;
    steadyDecodeTps?: number;
    maxStepMs?: number;
    cacheHitRatio?: number;
  }>({});
  const [compactPhase, setCompactPhase] = useState<string | undefined>();
  // Add-on context shown above the chat. The stored text/scope are kept apart
  // from the in-progress edit so a host echo cannot overwrite what is typed.
  const [pinnedText, setPinnedText] = useState("");
  const [pinnedDraft, setPinnedDraft] = useState("");
  const [pinnedAllConversations, setPinnedAllConversations] = useState(false);
  const [pinnedDraftAllConversations, setPinnedDraftAllConversations] = useState(false);
  const [pinnedEditing, setPinnedEditing] = useState(false);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [dismissedJobIds, setDismissedJobIds] = useState<Set<string>>(
    persistedDismissedJobIds,
  );
  const [jobDetail, setJobDetail] = useState<
    (JobSummary & { stdout: string; stderr: string }) | null
  >(null);
  const [checkpoints, setCheckpoints] = useState<
    Array<Record<string, unknown>>
  >([]);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [hunks, setHunks] = useState<Array<Record<string, unknown>>>([]);
  const [hunksOpen, setHunksOpen] = useState(false);
  const [rewindSnaps, setRewindSnaps] = useState<Array<Record<string, unknown>>>([]);
  const [rewindOpen, setRewindOpen] = useState(false);
  // Host list requests are asynchronous. Keep the user's latest open/close
  // intent outside React state so a late response cannot reopen a panel they
  // just dismissed.
  const checkpointsIntentRef = useRef(false);
  const hunksIntentRef = useRef(false);
  const rewindIntentRef = useRef(false);
  const [dictating, setDictating] = useState(false);
  /** Forces relative checkpoint labels ("2m ago") to refresh while the panel is open. */
  const [nowTick, setNowTick] = useState(() => Date.now());
  /** Sum of estimated USD for completed runs in this chat (not including the in-flight run). */
  const [sessionCostUsd, setSessionCostUsd] = useState(0);
  const runCommittedRef = useRef(false);
  const runUsageRef = useRef<{
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    efficiency?: Efficiency;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
    lastInputTokens?: number;
    requestCount?: number;
    maxInputTokens?: number;
    longContextRequestCount?: number;
    nextPromptEstTokens?: number;
    runCostUsd?: number;
    ttftMs?: number;
    avgTtftMs?: number;
    decodeTps?: number;
    steadyDecodeTps?: number;
    maxStepMs?: number;
    cacheHitRatio?: number;
  }>({});
  const modelRef = useRef("");
  const modelMetaRef = useRef<ModelPrice | undefined>(undefined);
  const [verifyMsg, setVerifyMsg] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLElement | null>(null);
  const readingTrackerRef = useRef<ReturnType<typeof installThreadReading>>();
  const readingContextRef = useRef<ReadingContext>({ enabled: false, hasContent: false });
  readingContextRef.current = {
    chatId: transcriptLoadingRef.current ? undefined : chatId,
    enabled: humanTimingEnabled && panel === "chat",
    hasContent: items.length > 0,
  };
  const queryNodesRef = useRef(new Map<number, HTMLDivElement>());
  const queryJumpAnimationTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const autoApproveRef = useRef<HTMLDivElement>(null);
  /** When false, streaming tokens must not yank scroll away from the user. */
  const stickToBottomRef = useRef(true);
  const streamingRef = useRef(false);
  const handleUserMessageMount = useCallback((eventIndex: number, element: HTMLDivElement | null) => {
    if (element) {
      queryNodesRef.current.set(eventIndex, element);
    } else {
      queryNodesRef.current.delete(eventIndex);
    }
  }, []);
  const updateActiveQueryFromViewport = useCallback(() => {
    const container = messagesRef.current;
    if (!container || queryNodesRef.current.size === 0) return;
    const center = container.getBoundingClientRect().top + container.clientHeight * 0.38;
    let closest: number | undefined;
    let distance = Number.POSITIVE_INFINITY;
    for (const [eventIndex, element] of queryNodesRef.current) {
      const rect = element.getBoundingClientRect();
      const nextDistance = Math.abs(rect.top - center);
      if (nextDistance < distance) {
        distance = nextDistance;
        closest = eventIndex;
      }
    }
    if (closest !== undefined) {
      setActiveQueryEventIndex((previous) => previous === closest ? previous : closest);
    }
  }, []);
  const navigateToQuery = useCallback((entry: QueryIndexEntry) => {
    const itemIndex = items.findIndex(
      (item) => item.kind === "user" && item.eventIndex === entry.eventIndex,
    );
    if (itemIndex >= 0) {
      setRenderWindow((current) => Math.max(current, items.length - itemIndex + 1));
      setPendingQueryJump(entry);
      return;
    }
    post({ type: "jump_to_query", eventIndex: entry.eventIndex });
  }, [items]);
  const navigateRelativeQuery = useCallback((direction: -1 | 1) => {
    if (queryIndex.length === 0) return;
    const current = queryIndex.findIndex((entry) => entry.eventIndex === activeQueryEventIndex);
    const fallback = direction < 0 ? queryIndex.length : -1;
    const next = Math.max(0, Math.min(queryIndex.length - 1, (current >= 0 ? current : fallback) + direction));
    navigateToQuery(queryIndex[next]);
  }, [activeQueryEventIndex, navigateToQuery, queryIndex]);
  const handleAskDraftChange = useCallback((requestId: string, draft: string) => {
    setItems((prev) =>
      prev.map((it) => (it.kind === "ask" && it.requestId === requestId ? { ...it, draft } : it)),
    );
  }, []);
  const handlePlanFeedbackChange = useCallback((requestId: string, draft: string) => {
    setItems((prev) =>
      prev.map((it) =>
        it.kind === "plan_approval" && it.requestId === requestId
          ? { ...it, feedbackDraft: draft }
          : it,
      ),
    );
  }, []);
  const handlePlanFeedbackToggle = useCallback((requestId: string, open: boolean) => {
    setItems((prev) =>
      prev.map((it) =>
        it.kind === "plan_approval" && it.requestId === requestId
          ? { ...it, feedbackOpen: open }
          : it,
      ),
    );
  }, []);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** Which editor owns the next focus after Markdown changes its renderer. */
  const composerFocusTargetRef = useRef<"plain" | "rich">();
  const bugReportTextareaRef = useRef<HTMLTextAreaElement>(null);
  const localAttachInputRef = useRef<HTMLInputElement>(null);
  const persistTimer = useRef<number | undefined>();
  const settingsSaveTimer = useRef<number | undefined>();
  /** Skip one effect cycle after applying host-pushed settings (avoid save loops). */
  const skipSettingsAutosave = useRef(true);
  /** True after the first host settings payload — blocks empty initial autosave. */
  const settingsAutosaveReady = useRef(false);
  /** Last settings patch we asked the host to persist — verified on `settings` reply. */
  const pendingSettingsPatch = useRef<Record<string, unknown> | null>(null);
  /** Revisioned saves make host replies deterministic even when several are queued. */
  const settingsRevision = useRef(0);
  const pendingSettingsSaves = useRef(
    new Map<number, { key: string; patch: Record<string, unknown> }>(),
  );

  useLayoutEffect(() => {
    if (composerFocusTargetRef.current !== "plain" || !textareaRef.current) return;
    const textarea = textareaRef.current;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    composerFocusTargetRef.current = undefined;
  }, [draft]);
  /**
   * Fingerprint of last *confirmed* settings (host ok / cancelled revert).
   * Autosave only runs when local settings differ — prevents forever PUT loops.
   */
  const committedSettingsKey = useRef<string>("");
  /** Fingerprint of in-flight save — not committed until host confirms. */
  const inflightSettingsKey = useRef<string>("");
  /** Latest settings for message-handler stale-echo checks (avoid clobber). */
  const settingsRef = useRef<Record<string, unknown>>({});
  const postSettingsSave = useCallback((
    patch: Record<string, unknown>,
    localSettings: Record<string, unknown>,
  ) => {
    const revision = ++settingsRevision.current;
    const key = settingsSaveKey(localSettings);
    settingsRef.current = localSettings;
    pendingSettingsPatch.current = patch;
    inflightSettingsKey.current = key;
    pendingSettingsSaves.current.set(revision, { key, patch });
    for (const oldRevision of pendingSettingsSaves.current.keys()) {
      if (oldRevision < revision - 32) pendingSettingsSaves.current.delete(oldRevision);
    }
    if (
      ["provider", "model", "bedrock_mode", "wire_api", "reasoning_effort"].some((k) =>
        Object.prototype.hasOwnProperty.call(patch, k),
      )
    ) {
      const nextRoute = modelRouteForSettings(localSettings);
      threadModelRouteRef.current = nextRoute;
      setThreadModelRoute(nextRoute);
    }
    post({ type: "save_settings", revision, settings: patch });
    return revision;
  }, []);
  /** One-shot preferred-model fill (empty model only) — never loop on catalog mismatch. */
  const preferredModelFilled = useRef(false);
  /** Dedupe one-shot heal of vendor-incompatible leftovers (e.g. llama3.1 on OpenAI). */
  const incompatibleModelHealKey = useRef("");
  const historySearchTimer = useRef<number | undefined>();

  useEffect(() => {
    if (!autoApproveOpen) return;

    const dismissOnOutsidePointer = (event: PointerEvent) => {
      if (!autoApproveRef.current?.contains(event.target as Node)) {
        setAutoApproveOpen(false);
      }
    };
    const dismissOnWindowBlur = () => setAutoApproveOpen(false);

    document.addEventListener("pointerdown", dismissOnOutsidePointer);
    window.addEventListener("blur", dismissOnWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", dismissOnOutsidePointer);
      window.removeEventListener("blur", dismissOnWindowBlur);
    };
  }, [autoApproveOpen]);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const attachmentRequestsRef = useRef(new Set<string>());
  const [attachmentUploads, setAttachmentUploads] = useState(0);
  const [bugReportOpen, setBugReportOpen] = useState(false);
  const [bugReportText, setBugReportText] = useState("");
  const [bugReportShots, setBugReportShots] = useState<
    Array<{ name: string; mediaType: string; data: string }>
  >([]);
  const [bugReportBusy, setBugReportBusy] = useState(false);
  const [bugReportStatus, setBugReportStatus] = useState("");
  const [bugReportDictating, setBugReportDictating] = useState(false);

  const commitRunCost = (u: {
    promptTokens?: number;
    completionTokens?: number;
    efficiency?: Efficiency;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
  }, serverSession?: number) => {
    if (runCommittedRef.current) {
      return;
    }
    if (typeof serverSession === "number") {
      setSessionCostUsd(serverSession);
      runCommittedRef.current = true;
      return;
    }
    const cost = estimateCostUsd(
      modelRef.current,
      u.promptTokens || 0,
      u.completionTokens || 0,
      modelMetaRef.current,
      String(settingsRef.current.provider || ""),
      u.cachedInputTokens || 0,
      u.cacheCreationTokens || 0,
      threadModelRouteRef.current?.fast_mode === true,
    );
    if (cost != null && cost > 0) {
      setSessionCostUsd((s) => s + cost);
    }
    runCommittedRef.current = true;
  };

  const resetSessionCost = (seed = 0) => {
    setUsage({});
    runUsageRef.current = {};
    setSessionCostUsd(seed);
    runCommittedRef.current = false;
  };

  const openCheckpoints = () => {
    checkpointsIntentRef.current = true;
    post({ type: "list_checkpoints", open: true });
  };
  const closeCheckpoints = () => {
    checkpointsIntentRef.current = false;
    setCheckpointsOpen(false);
  };
  const toggleCheckpoints = () => {
    if (checkpointsIntentRef.current) {
      closeCheckpoints();
    } else {
      openCheckpoints();
    }
  };

  const openHunks = () => {
    hunksIntentRef.current = true;
    post({ type: "list_hunks", open: true });
  };
  const closeHunks = () => {
    hunksIntentRef.current = false;
    setHunksOpen(false);
  };
  const toggleHunks = () => {
    if (hunksIntentRef.current) {
      closeHunks();
    } else {
      openHunks();
    }
  };

  const openRewind = () => {
    rewindIntentRef.current = true;
    post({ type: "list_rewind", open: true });
  };
  const closeRewind = () => {
    rewindIntentRef.current = false;
    setRewindOpen(false);
  };
  const toggleRewind = () => {
    if (rewindIntentRef.current) {
      closeRewind();
    } else {
      openRewind();
    }
  };

  const workspaceName = useMemo(
    () => (workspace ? workspace.split(/[/\\]/).pop() : "ClawAgents"),
    [workspace],
  );

  const acknowledgeUnread = useCallback((id: string | undefined) => {
    if (!id) return;
    setUnreadChatIds((previous) => acknowledgeThreadUnread(previous, id));
  }, []);

  const showPanel = useCallback((next: Panel) => {
    panelRef.current = next;
    setPanel(next);
    if (next === "chat") acknowledgeUnread(chatIdRef.current);
    else {
      endHumanInput();
      readingTrackerRef.current?.pause();
      setReadingRequest(undefined);
    }
  }, [acknowledgeUnread, endHumanInput]);

  // Keep chatIdRef in sync so the onMessage closure (which never
  // re-creates thanks to the [] deps array) can read the latest value.
  useEffect(() => {
    chatIdRef.current = chatId;
  }, [chatId]);

  const replaceSideChat = useCallback((
    parentChatId: string,
    replacement: SideChat | null | ((current: SideChat) => SideChat | null),
  ) => {
    const current = sideChatsRef.current;
    const existing = current[parentChatId];
    const nextSideChat = typeof replacement === "function"
      ? existing ? replacement(existing) : null
      : replacement;
    if (nextSideChat === existing) return;
    const next = { ...current };
    if (nextSideChat) next[parentChatId] = nextSideChat;
    else delete next[parentChatId];
    // Make routing changes visible synchronously between closely spaced events.
    sideChatsRef.current = next;
    setSideChats(next);
  }, []);

  useEffect(() => {
    sideChatsRef.current = sideChats;
  }, [sideChats]);

  useEffect(() => {
    if (!chatGroupsHydrated) return;
    const valid = new Set(chatGroups.map((group) => `group:${group.id}`));
    const pruneDeletedGroups = (previous: Record<string, boolean>) => {
      const next = Object.fromEntries(Object.entries(previous).filter(([key]) =>
        !key.startsWith("group:") || valid.has(key)));
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    };
    setHistorySectionsExpanded(pruneDeletedGroups);
    setThreadSectionsExpanded(pruneDeletedGroups);
  }, [chatGroups, chatGroupsHydrated]);

  useEffect(() => {
    const api = getVsCodeApi();
    const previous = api.getState();
    api.setState({
      ...(previous && typeof previous === "object" ? previous : {}),
      conversationTabs: openConversationTabs,
      [THREAD_UNREAD_STATE_KEY]: serializeUnreadThreads(unreadChatIds),
      historySectionsExpanded,
      threadSectionsExpanded,
      [DISMISSED_JOB_IDS_STATE_KEY]: [...dismissedJobIds].slice(
        -MAX_PERSISTED_DISMISSED_JOBS,
      ),
    });
  }, [dismissedJobIds, historySectionsExpanded, openConversationTabs, threadSectionsExpanded, unreadChatIds]);

  useEffect(() => {
    const acknowledgeVisibleThread = () => {
      if (document.visibilityState === "visible" && panelRef.current === "chat") {
        acknowledgeUnread(chatIdRef.current);
      }
    };
    document.addEventListener("visibilitychange", acknowledgeVisibleThread);
    return () => document.removeEventListener("visibilitychange", acknowledgeVisibleThread);
  }, [acknowledgeUnread]);

  useEffect(() => {
    if (!forkNotice) return;
    const timer = window.setTimeout(() => setForkNotice(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [forkNotice]);

  useEffect(() => cancelThreadsPopoverClose, [cancelThreadsPopoverClose]);

  useLayoutEffect(() => {
    if (!threadsPopoverOpen) {
      setThreadsPopoverPosition(null);
      return;
    }
    const placeThreadsPopover = () => {
      const trigger = threadsTriggerRef.current;
      if (!trigger) return;
      const edge = 8;
      const gap = 5;
      const minimumHeight = 80;
      const triggerRect = trigger.getBoundingClientRect();
      const width = Math.min(320, Math.max(0, window.innerWidth - edge * 2));
      const maxLeft = Math.max(edge, window.innerWidth - edge - width);
      const left = Math.min(Math.max(edge, triggerRect.right - width), maxLeft);
      const top = Math.max(
        edge,
        Math.min(triggerRect.bottom + gap, window.innerHeight - edge - minimumHeight),
      );
      setThreadsPopoverPosition({
        left,
        top,
        width,
        maxHeight: Math.max(minimumHeight, window.innerHeight - top - edge),
      });
    };
    placeThreadsPopover();
    window.addEventListener("resize", placeThreadsPopover);
    window.addEventListener("scroll", placeThreadsPopover, true);
    return () => {
      window.removeEventListener("resize", placeThreadsPopover);
      window.removeEventListener("scroll", placeThreadsPopover, true);
    };
  }, [threadsPopoverOpen]);

  useEffect(() => {
    if (!threadsPopoverOpen) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest(".threads-popover-root")) {
        cancelThreadsPopoverClose();
        setThreadsPopoverOpen(false);
        setThreadsPopoverPinned(false);
      }
    };
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        cancelThreadsPopoverClose();
        setThreadsPopoverOpen(false);
        setThreadsPopoverPinned(false);
      }
    };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", dismissWithEscape);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", dismissWithEscape);
    };
  }, [cancelThreadsPopoverClose, threadsPopoverOpen]);

  useEffect(() => {
    // Returns true when an incoming streaming event belongs to a different
    // conversation than the one currently displayed. Events without a
    // chatId field are assumed to belong to the current conversation
    // (backward compatibility).
    const isStaleEvent = (msg: HostToWebview): boolean => {
      const id = (msg as { chatId?: string }).chatId;
      return Boolean(id && chatIdRef.current && id !== chatIdRef.current);
    };

    const applySideChatEvent = (msg: HostToWebview): boolean => {
      const owner = (msg as { chatId?: string }).chatId;
      if (!owner) return false;
      const parentChatId = Object.keys(sideChatsRef.current).find(
        (candidate) => sideChatsRef.current[candidate]?.chatId === owner,
      );
      if (!parentChatId) return false;
      const isInteractivePrompt = INTERACTIVE_EVENT_TYPES.has(msg.type);
      replaceSideChat(parentChatId, (current) => {
        if (current.chatId !== owner) return current;
        const append = (item: ChatItem, reveal = false) => ({
          ...current,
          items: [...current.items, item],
          minimized: reveal ? false : current.minimized,
        });
        const hasRequest = (requestId: string) =>
          current.items.some(
            (item) =>
              (item.kind === "permission" || item.kind === "ask" || item.kind === "plan_approval") &&
              item.requestId === requestId,
          );
        switch (msg.type) {
          case "thread_run_state": return { ...current, busy: msg.running };
          case "model_changed": return append({ kind: "model_change", text: msg.text });
          case "user_echo": return { ...append({ kind: "user", text: msg.text, timestamp: messageTimestamp() }), busy: true };
          case "status": {
            const items = [...current.items];
            const last = items[items.length - 1];
            if (last?.kind === "status") items[items.length - 1] = { kind: "status", text: msg.message };
            else items.push({ kind: "status", text: msg.message });
            return { ...current, items };
          }
          case "assistant_delta": {
            const items = [...current.items];
            const last = items[items.length - 1];
            if (last?.kind === "assistant") items[items.length - 1] = { ...last, text: last.text + msg.delta };
            else items.push({ kind: "assistant", text: msg.delta, timestamp: messageTimestamp() });
            return { ...current, items };
          }
          case "assistant_reset": {
            // The model stream was retried: drop the partial answer so the
            // re-sent text does not appear after it.
            const last = current.items[current.items.length - 1];
            if (last?.kind !== "assistant") return current;
            return { ...current, items: current.items.slice(0, -1) };
          }
          case "assistant_message": {
            if (!msg.text.trim()) return current;
            const items = [...current.items];
            const last = items[items.length - 1];
            if (last?.kind === "assistant") items[items.length - 1] = { ...last, text: msg.text };
            else items.push({ kind: "assistant", text: msg.text, timestamp: messageTimestamp() });
            return { ...current, items };
          }
          case "tool_started": {
            const receivedAt = Date.now();
            return append({
              kind: "tool",
              id: msg.id,
              name: msg.name,
              args: msg.args,
              filePath: msg.filePath,
              status: "running",
              startedAt: perceivedToolStart(current.items, receivedAt),
            });
          }
          case "tool_completed": {
            let matched = false;
            const completedAt = Date.now();
            const items = current.items.map((item) => {
              if (item.kind === "tool" && item.id === msg.id) {
                matched = true;
                return {
                  ...item,
                  status: "done" as const,
                  success: msg.success,
                  output: msg.output,
                  filePath: msg.filePath || item.filePath,
                  completedAt,
                  durationMs: item.startedAt === undefined
                    ? undefined
                    : completedAt - item.startedAt,
                };
              }
              return item;
            });
            if (!matched) {
              const startedAt = perceivedToolStart(current.items, completedAt);
              items.push({
                kind: "tool",
                id: msg.id || msg.name,
                name: msg.name,
                status: "done",
                success: msg.success,
                output: msg.output,
                filePath: msg.filePath,
                startedAt,
                completedAt,
                durationMs: completedAt - startedAt,
              });
            }
            return { ...current, items };
          }
          case "permission_required":
            if (hasRequest(msg.requestId)) return current;
            return append({ kind: "permission", requestId: msg.requestId, tool: msg.tool, filePath: msg.filePath, command: msg.command, reason: msg.reason }, true);
          case "ask_user_required":
            if (hasRequest(msg.requestId)) return current;
            return append(
              {
                kind: "ask",
                requestId: msg.requestId,
                question: msg.question,
                secret: msg.secret,
                command: msg.command,
                draft: "",
              },
              true,
            );
          case "plan_approval_required":
            if (hasRequest(msg.requestId)) return current;
            return append({ kind: "plan_approval", requestId: msg.requestId, planText: msg.planText }, true);
          case "plan_approved": return { ...current, items: current.items.map((item) => item.kind === "plan_approval" && !item.resolved ? { ...item, resolved: "approve" as const } : item) };
          case "file_changed": return append({ kind: "file", path: msg.path });
          case "done": return { ...append({ kind: "status", text: formatCompletionStatus(msg.status) }), busy: false };
          case "error": return { ...append({ kind: "error", text: msg.message }), busy: false };
          case "cancelled": return { ...append({ kind: "status", text: "Cancelled" }), busy: false };
          default: return current;
        }
      });
      if (isInteractivePrompt && parentChatId !== chatIdRef.current) {
        const reason =
          msg.type === "permission_required" ? "permission"
          : msg.type === "ask_user_required" ? "ask"
          : "plan_approval";
        setChatAttention((prev) => {
          const next = new Map(prev);
          next.set(parentChatId, reason);
          return next;
        });
      }
      return true;
    };

    const onMessage = (event: MessageEvent<HostToWebview>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || !("type" in msg)) {
        return;
      }
      if (applySideChatEvent(msg)) return;
      const ownerChatId = (msg as { chatId?: string }).chatId;
      const outputIsVisible =
        ownerChatId === chatIdRef.current &&
        panelRef.current === "chat" &&
        document.visibilityState === "visible";
      if (
        ownerChatId &&
        BACKGROUND_OUTPUT_EVENT_TYPES.has(msg.type) &&
        !outputIsVisible
      ) {
        setUnreadChatIds((previous) => markThreadUnread(previous, ownerChatId));
      }
      if (RUN_SCOPED_EVENT_TYPES.has(msg.type) && isStaleEvent(msg)) {
        if (INTERACTIVE_EVENT_TYPES.has(msg.type)) {
          if (ownerChatId) {
            const reason =
              msg.type === "permission_required" ? "permission"
              : msg.type === "ask_user_required" ? "ask"
              : "plan_approval";
            setChatAttention((prev) => {
              const next = new Map(prev);
              next.set(ownerChatId, reason);
              return next;
            });
          }
        }
        return;
      }
      switch (msg.type) {
        case "human_timing_enabled":
          humanTimingEnabledRef.current = msg.enabled;
          setHumanTimingEnabled(msg.enabled);
          if (!msg.enabled) endHumanInput();
          break;
        case "conversation_timing":
          if (!isStaleEvent(msg)) setConversationTiming(msg.timing);
          break;
        case "side_chat_open":
          {
            const nextSideChat: SideChat = {
            parentChatId: msg.parentChatId,
            chatId: msg.chatId,
            title: msg.title || "Forked conversation",
            mode: msg.mode,
            modelRoute: msg.modelRoute,
            items: (msg.items as ChatItem[]) || [],
            busy: false,
            minimized: false,
            draft: "",
            };
            // A user can submit immediately after the overlay is painted;
            // make the event owner visible before React's state effect runs.
            replaceSideChat(msg.parentChatId, nextSideChat);
          }
          break;
        case "ready":
          setWorkspace(msg.workspace);
          setModel(msg.model || "default");
          setMode(msg.mode);
          if (msg.interaction === "interactive" || msg.interaction === "auto") {
            setInteraction(msg.mode === "read_only" ? "interactive" : msg.interaction);
          } else if (msg.mode === "read_only") {
            setInteraction("interactive");
          }
          if (typeof msg.caveman === "boolean") {
            setCaveman(msg.caveman);
          }
          if (typeof msg.goal === "boolean") {
            setGoalMode(msg.goal);
          }
          setHasApiKey(msg.hasApiKey);
          if (typeof msg.hasTavilyKey === "boolean") {
            setHasTavilyKey(msg.hasTavilyKey);
          }
          if (typeof msg.hasBedrockKey === "boolean") {
            setHasBedrockKey(msg.hasBedrockKey);
          }
          if (typeof msg.hasAwsCreds === "boolean") {
            setHasAwsCreds(msg.hasAwsCreds);
          }
          if (typeof msg.hasOpenAIKey === "boolean") {
            setHasOpenAIKey(msg.hasOpenAIKey);
            setProviderKeysHydrated(true);
          }
          if (typeof msg.hasAnthropicKey === "boolean") {
            setHasAnthropicKey(msg.hasAnthropicKey);
            setProviderKeysHydrated(true);
          }
          if (typeof msg.hasXaiKey === "boolean") {
            setHasXaiKey(msg.hasXaiKey);
            setProviderKeysHydrated(true);
          }
          if (typeof msg.hasGeminiKey === "boolean") {
            setHasGeminiKey(msg.hasGeminiKey);
            setProviderKeysHydrated(true);
          }
          if (typeof msg.includeContextByDefault === "boolean") {
            setIncludeContext(msg.includeContextByDefault);
          }
          setSidecar(msg.sidecar);
          chatIdRef.current = msg.chatId;
          setChatId(msg.chatId);
          setChats(msg.chats || []);
          setChatGroups(msg.chatGroups || []);
          setChatGroupsHydrated(true);
          const readyRoute = (msg.chats || []).find((chat) => chat.id === msg.chatId)?.model_route ?? null;
          threadModelRouteRef.current = readyRoute;
          setThreadModelRoute(readyRoute);
          setUnreadChatIds((previous) => {
            const retained = retainAvailableUnreadThreads(
              previous,
              new Set((msg.chats || []).map((chat) => chat.id)),
            );
            return panelRef.current === "chat" && document.visibilityState === "visible" && msg.chatId
              ? acknowledgeThreadUnread(retained, msg.chatId)
              : retained;
          });
          setOpenConversationTabs((previous) => {
            const reconciled = reconcileConversationTabs(previous, msg.chats || []);
            return msg.chatId
              ? upsertConversationTab(reconciled, msg.chatId, msg.chats || [])
              : reconciled;
          });
          if (msg.settings) {
            const localKey = settingsSaveKey(settingsRef.current);
            const dirty =
              Boolean(localKey) && localKey !== committedSettingsKey.current;
            if (!dirty) {
              skipSettingsAutosave.current = true;
              settingsAutosaveReady.current = true;
              committedSettingsKey.current = settingsSaveKey(msg.settings);
              settingsRef.current = msg.settings;
              setSettings(msg.settings);
              if (typeof msg.settings.model === "string" && msg.settings.model) {
                setModel(msg.settings.model);
              }
            } else {
              settingsAutosaveReady.current = true;
            }
          }
          if (msg.providers) {
            setProviders(msg.providers as Provider[]);
          }
          if (msg.diagnostics) {
            setDiagnostics(msg.diagnostics);
          }
          if (msg.stats) {
            setStats(msg.stats);
          }
          // Quiet refresh only when the advanced restore UI is enabled.
          if (ADVANCED_RESTORE_FEATURES_AVAILABLE) {
            post({ type: "list_checkpoints", open: false });
          }
          break;
        case "sidecar":
          setSidecar(msg.state);
          setSidecarDetail(msg.detail);
          break;
        case "stranded_interject": {
          // Host normally queues these; if an event leaks here, surface it and
          // re-queue so the redirect is not silently dropped.
          const prompts = (msg.prompts || [])
            .map((p: unknown) => String(p || "").trim())
            .filter(Boolean);
          if (prompts.length) {
            setItems((prev) => [
              ...prev,
              {
                kind: "status",
                text: `Queued stranded redirect${prompts.length > 1 ? "s" : ""}`,
              },
            ]);
            for (const text of prompts) {
              post({ type: "queue_send", text, chatId: chatIdRef.current,
                modelRoute: threadModelRouteRef.current ?? undefined });
            }
          }
          break;
        }
        case "chats":
          setChats(msg.chats || []);
          setUnreadChatIds((previous) => retainAvailableUnreadThreads(
            previous,
            new Set((msg.chats || []).map((chat) => chat.id)),
          ));
          if (chatIdRef.current) {
            const visible = (msg.chats || []).find((chat) => chat.id === chatIdRef.current);
            if (visible) {
              setBusy(Boolean(visible.running));
              if (visible.model_route) {
                threadModelRouteRef.current = visible.model_route;
                setThreadModelRoute(visible.model_route);
              }
              if (!visible.running) streamingRef.current = false;
            }
          }
          setOpenConversationTabs((previous) => {
            const reconciled = reconcileConversationTabs(previous, msg.chats || []);
            if (
              msg.chatId &&
              (pendingNewChatRef.current ||
                !chatIdRef.current ||
                msg.chatId === chatIdRef.current)
            ) {
              return upsertConversationTab(reconciled, msg.chatId, msg.chats || []);
            }
            return reconciled;
          });
          setHistorySearching(false);
          if (
            msg.chatId &&
            (pendingNewChatRef.current ||
              !chatIdRef.current ||
              msg.chatId === chatIdRef.current)
          ) {
            chatIdRef.current = msg.chatId;
            setChatId(msg.chatId);
          }
          break;
        case "chat_groups":
          setChatGroups(msg.groups || []);
          setChatGroupsHydrated(true);
          setOpenGroupMenuId(undefined);
          break;
        case "thread_run_state":
          setChats((previous) => previous.map((chat) =>
            chat.id === msg.chatId ? { ...chat, running: msg.running } : chat));
          setOpenConversationTabs((previous) => previous.map((tab) =>
            tab.id === msg.chatId ? { ...tab, running: msg.running } : tab));
          if (chatIdRef.current === msg.chatId) {
            setBusy(msg.running);
            if (!msg.running) streamingRef.current = false;
          }
          break;
        case "chat_model_route":
          setChats((previous) => previous.map((chat) =>
            chat.id === msg.chatId ? { ...chat, model_route: msg.modelRoute } : chat));
          if (chatIdRef.current === msg.chatId) {
            threadModelRouteRef.current = msg.modelRoute;
            setThreadModelRoute(msg.modelRoute);
            setModel(msg.modelRoute.model || "default");
          }
          break;
        case "model_changed":
          if (isStaleEvent(msg)) break;
          setItems((prev) => [...prev, { kind: "model_change", text: msg.text }]);
          break;
        case "settings": {
          const incoming = msg.settings || {};
          if (msg.providers) {
            setProviders(msg.providers as Provider[]);
          }
          // Authoritative host key flags travel with every catalog push.
          if (typeof msg.hasApiKey === "boolean") setHasApiKey(msg.hasApiKey);
          if (typeof msg.hasTavilyKey === "boolean") setHasTavilyKey(msg.hasTavilyKey);
          if (typeof msg.hasBedrockKey === "boolean") setHasBedrockKey(msg.hasBedrockKey);
          if (typeof msg.hasAwsCreds === "boolean") setHasAwsCreds(msg.hasAwsCreds);
          if (typeof msg.hasOpenAIKey === "boolean") setHasOpenAIKey(msg.hasOpenAIKey);
          if (typeof msg.hasAnthropicKey === "boolean") {
            setHasAnthropicKey(msg.hasAnthropicKey);
          }
          if (typeof msg.hasGeminiKey === "boolean") setHasGeminiKey(msg.hasGeminiKey);
          if (typeof msg.hasXaiKey === "boolean") setHasXaiKey(msg.hasXaiKey);
          if (
            typeof msg.hasOpenAIKey === "boolean" ||
            typeof msg.hasAnthropicKey === "boolean" ||
            typeof msg.hasGeminiKey === "boolean" ||
            typeof msg.hasXaiKey === "boolean"
          ) {
            setProviderKeysHydrated(true);
          }
          const applySettingsSnapshot = (status: string) => {
            pendingSettingsPatch.current = null;
            inflightSettingsKey.current = "";
            skipSettingsAutosave.current = true;
            settingsAutosaveReady.current = true;
            committedSettingsKey.current = settingsSaveKey(incoming);
            settingsRef.current = incoming;
            setSettings(incoming);
            if (typeof incoming.model === "string" && incoming.model) {
              setModel(incoming.model);
            }
            setVerifyMsg(status);
          };
          if (msg.saveOutcome && typeof msg.revision === "number") {
            const pendingSave = pendingSettingsSaves.current.get(msg.revision);
            const decision = decideSettingsReply({
              replyRevision: msg.revision,
              latestRevision: settingsRevision.current,
              pendingRevision: pendingSave ? msg.revision : undefined,
              localMatchesPending: Boolean(
                pendingSave
                && settingsSaveKey(settingsRef.current) === pendingSave.key
              ),
            });
            pendingSettingsSaves.current.delete(msg.revision);
            if (decision.kind === "ignore_stale") {
              break;
            }
            if (decision.kind === "keep_local") {
              pendingSettingsPatch.current = null;
              inflightSettingsKey.current = "";
              committedSettingsKey.current = settingsSaveKey(incoming);
              setVerifyMsg("Saved; preserving newer local edits…");
              break;
            }
            applySettingsSnapshot(
              msg.saveOutcome === "cancelled" ? "Settings save cancelled" : "Saved ✓",
            );
            break;
          }
          // Trust-modal cancel (or explicit host revert) — always apply snapshot.
          if (msg.saveOutcome === "cancelled") {
            applySettingsSnapshot("Settings save cancelled");
            break;
          }
          const pending = pendingSettingsPatch.current;
          if (pending) {
            const failed = settingsPatchMismatches(pending, incoming);
            if (failed.length > 0) {
              // Stale reply (e.g. IAM echo after user chose Mantle) — keep local
              // UI and keep pending so a matching reply can still land. Clear
              // inflight only after a short window via retry (local ≠ committed).
              setVerifyMsg(
                `Ignoring stale settings (${failed.join(", ")}) — keeping your Access mode`,
              );
              break;
            }
            applySettingsSnapshot("Saved ✓");
            break;
          }
          // Unsolicited push (load/ready) — never clobber in-progress edits.
          const localKey = settingsSaveKey(settingsRef.current);
          if (
            localKey &&
            (localKey !== committedSettingsKey.current ||
              Boolean(inflightSettingsKey.current))
          ) {
            break;
          }
          // Post-commit race: a late getSettings can still push IAM while the
          // UI is on Mantle. Never demote Mantle → IAM without an explicit save.
          if (
            msg.saveOutcome !== "ok" &&
            isMantleSettings(settingsRef.current) &&
            !isMantleSettings(incoming)
          ) {
            break;
          }
          // Inverse: never hijack OpenAI/Anthropic/Gemini back to Bedrock on a
          // stale push (same class of bug as Mantle URL sticking after switch).
          const localProv = String(settingsRef.current.provider || "").toLowerCase();
          const incomingProv = String(incoming.provider || "").toLowerCase();
          if (
            msg.saveOutcome !== "ok" &&
            ["openai", "anthropic", "gemini", "ollama", "meta", "profile:gemma-agentic"].includes(localProv) &&
            incomingProv === "bedrock"
          ) {
            break;
          }
          skipSettingsAutosave.current = true;
          settingsAutosaveReady.current = true;
          committedSettingsKey.current = settingsSaveKey(incoming);
          settingsRef.current = incoming;
          setSettings(incoming);
          if (typeof incoming.model === "string" && incoming.model) {
            setModel(incoming.model);
          }
          setVerifyMsg((v) => (v === "Saving…" ? "Saved ✓" : v));
          break;
        }
        case "skill_dir_picked": {
          const path = (msg.path || "").trim();
          if (!path) break;
          setSettings((s) => {
            const cur = asStringList(s.skill_dirs);
            if (cur.includes(path)) return s;
            const ignored = asStringList(s.skill_ignore_dirs).filter((d) => d !== path);
            return { ...s, skill_dirs: [...cur, path], skill_ignore_dirs: ignored };
          });
          break;
        }
        case "skills_preview":
          setSkillsPreview({
            folders: msg.folders || [],
            skills: msg.skills || [],
            excluded: msg.excluded || [],
            ignored_dirs: msg.ignored_dirs || [],
            auto_discover: Boolean(msg.auto_discover),
            unavailable: msg.unavailable || {},
            quarantined: msg.quarantined || {},
            warnings: msg.warnings || [],
          });
          break;
        case "verify_result":
          setVerifyMsg(
            `${msg.provider}: ${msg.ok ? "✓" : "✗"} ${msg.detail || (msg.ok ? "ok" : "missing")}`,
          );
          if (
            msg.provider === "bedrock" ||
            msg.provider === "openai" ||
            msg.provider === "anthropic" ||
            msg.provider === "gemini" ||
            msg.provider === "tavily"
          ) {
            setProviderSetupMsg(`${msg.ok ? "✓" : "✗"} ${msg.detail || ""}`);
          }
          // Never parse "saved"/"cleared" from detail — that clobbered workspace
          // .env keys after Clear. Prefer explicit host flags when present.
          if (typeof msg.hasApiKey === "boolean") setHasApiKey(msg.hasApiKey);
          if (typeof msg.hasTavilyKey === "boolean") setHasTavilyKey(msg.hasTavilyKey);
          if (typeof msg.hasBedrockKey === "boolean") setHasBedrockKey(msg.hasBedrockKey);
          if (typeof msg.hasAwsCreds === "boolean") setHasAwsCreds(msg.hasAwsCreds);
          if (typeof msg.hasOpenAIKey === "boolean") setHasOpenAIKey(msg.hasOpenAIKey);
          if (typeof msg.hasAnthropicKey === "boolean") {
            setHasAnthropicKey(msg.hasAnthropicKey);
          }
          if (typeof msg.hasGeminiKey === "boolean") setHasGeminiKey(msg.hasGeminiKey);
          if (typeof msg.hasXaiKey === "boolean") setHasXaiKey(msg.hasXaiKey);
          if (
            typeof msg.hasOpenAIKey === "boolean" ||
            typeof msg.hasAnthropicKey === "boolean" ||
            typeof msg.hasGeminiKey === "boolean" ||
            typeof msg.hasXaiKey === "boolean"
          ) {
            setProviderKeysHydrated(true);
          }
          break;
        case "diagnostics":
          setDiagnostics(msg.data);
          break;
        case "gemma_local_status":
          setLocalGemmaStatus({ phase: msg.phase, message: msg.message, endpoint: msg.endpoint });
          break;
        case "graphify_status":
          setGraphifyStatus(msg.data || null);
          break;
        case "skill_usage":
          setSkillUsage(msg.data);
          break;
        case "harness_optimize_status":
          setHarnessOptimizeStatus(msg.data);
          break;
        case "stats":
          setStats(msg.data);
          break;
        case "restore": {
          const pendingNew =
            pendingNewChatRef.current || msg.restoreReason === "new_chat";
          pendingNewChatRef.current = false;
          const intentionalForkRestore =
            msg.restoreReason === "fork" && pendingForkRef.current;
          if (
            msg.chatId &&
            chatIdRef.current &&
            msg.chatId !== chatIdRef.current &&
            !pendingNew &&
            !intentionalForkRestore
          ) {
            break;
          }
          if (msg.restoreReason === "new_chat") {
            setForkNotice(null);
          }
          const restoredChatId =
            msg.chatId !== undefined ? msg.chatId || undefined : chatIdRef.current;
          if (restoredChatId !== chatIdRef.current) endHumanInput();
          setPinnedEditing(false);
          transcriptLoadingRef.current = false;
          draftOwnerRef.current = restoredChatId;
          draftOwnerBeforeNavRef.current = undefined;
          setQueryIndex([]);
          setActiveQueryEventIndex(undefined);
          setPendingQueryJump(undefined);
          setItems((msg.items as ChatItem[]) || []);
          // Selecting or forking into a conversation should reveal its newest
          // turn immediately, even when the previously viewed chat was scrolled up.
          stickToBottomRef.current = true;
          window.requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ block: "end" }));
          setRenderWindow(TRANSCRIPT_RENDER_CHUNK);
          pageRef.current = { pageGeneration: msg.pageGeneration ?? 0, before: msg.eventsOffset ?? 0 };
          setEventsHasMore(Boolean(msg.eventsHasMore));
          setDraft(msg.draft || "");
          setComposerPreviewCollapsed(false);
          setMode(msg.mode);
          if (msg.interaction === "interactive" || msg.interaction === "auto") {
            setInteraction(msg.mode === "read_only" ? "interactive" : msg.interaction);
          } else if (msg.mode === "read_only") {
            setInteraction("interactive");
          }
          if (msg.autoApprove) {
            setAutoApprove((prev) => ({ ...prev, ...msg.autoApprove }));
          }
          if (typeof msg.caveman === "boolean") {
            setCaveman(msg.caveman);
          }
          if (typeof msg.goal === "boolean") {
            setGoalMode(msg.goal);
          }
          if (msg.chatId !== undefined) {
            chatIdRef.current = restoredChatId;
            setChatId(restoredChatId);
            if (restoredChatId) {
              setOpenConversationTabs((previous) =>
                upsertConversationTab(
                  previous,
                  restoredChatId,
                  [],
                  typeof msg.chatTitle === "string" ? msg.chatTitle : undefined,
                ),
              );
            }
          }
          threadModelRouteRef.current = msg.modelRoute ?? null;
          setThreadModelRoute(msg.modelRoute ?? null);
          if (msg.modelRoute?.model) setModel(msg.modelRoute.model);
          // Prefer persisted session total from chat meta (survives reload).
          resetSessionCost(
            typeof msg.sessionCostUsd === "number" ? msg.sessionCostUsd : 0,
          );
          setUsage(msg.usage ?? {});
          runUsageRef.current = msg.usage ?? {};
          setBusy(Boolean(msg.busy));
          setConversationTiming(msg.timing);
          streamingRef.current = false;
          if (pendingForkRef.current) {
            pendingForkRef.current = false;
            const match = (chats || []).find((c) => c.id === msg.chatId);
            const rawTitle =
              (typeof msg.chatTitle === "string" && msg.chatTitle.trim()) ||
              match?.title ||
              "Forked Conversation";
            const displayTitle = rawTitle.startsWith("[Forked]")
              ? rawTitle
              : `[Forked] ${rawTitle}`;
            setForkNotice({ title: displayTitle, chatId: (msg.chatId as string) || "" });
          }
          if (msg.chatId) {
            showPanel("chat");
          }
          break;
        }
        case "query_index":
          if (msg.chatId !== chatIdRef.current) break;
          setQueryIndex(msg.entries);
          break;
        case "jump_to_query":
          if (msg.chatId !== chatIdRef.current) break;
          stickToBottomRef.current = false;
          setItems((msg.items as ChatItem[]) || []);
          setRenderWindow(Math.max(TRANSCRIPT_RENDER_CHUNK, msg.items.length));
          pageRef.current = { pageGeneration: msg.pageGeneration ?? 0, before: msg.eventsOffset ?? 0 };
          setEventsHasMore(Boolean(msg.eventsHasMore));
          setPendingQueryJump({
            eventIndex: msg.targetEventIndex,
            text: "",
          });
          break;
        case "prepend_items": {
          if (msg.chatId !== chatIdRef.current || transcriptLoadingRef.current ||
              msg.pageGeneration !== pageRef.current.pageGeneration || msg.before !== pageRef.current.before) break;
          const older = (msg.items as ChatItem[]) || [];
          if (older.length) {
            setItems((prev) => [...older, ...prev]);
            setRenderWindow((w) => w + older.length);
          }
          pageRef.current = { pageGeneration: msg.pageGeneration ?? 0, before: msg.eventsOffset ?? 0 };
          setEventsHasMore(Boolean(msg.eventsHasMore));
          break;
        }
        case "prepend":
          setDraft((d) => msg.text + d);
          textareaRef.current?.focus();
          break;
        case "images_pending":
          setPendingImages(msg.images);
          break;
        case "files_pending":
          setPendingFiles(msg.files);
          break;
        case "attachment_staged":
          if (attachmentRequestsRef.current.delete(msg.requestId)) {
            setAttachmentUploads(attachmentRequestsRef.current.size);
          }
          break;
        case "user_echo":
          if (isStaleEvent(msg)) break;
          setItems((prev) => [...prev, { kind: "user", text: msg.text, timestamp: messageTimestamp() }]);
          post({ type: "load_query_index" });
          setBusy(true);
          streamingRef.current = false;
          setUsage({});
          runUsageRef.current = {};
          runCommittedRef.current = false;
          break;
        case "status":
          if (isStaleEvent(msg)) break;
          setItems((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (
              last?.kind === "status" &&
              !last.text.startsWith("⚠") &&
              !isTurnTerminal("status", last.text)
            ) {
              next[next.length - 1] = { kind: "status", text: msg.message };
              return next;
            }
            return [...next, { kind: "status", text: msg.message }];
          });
          break;
        case "assistant_delta":
          if (isStaleEvent(msg)) break;
          setItems((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (last?.kind === "assistant" && streamingRef.current) {
              next[next.length - 1] = { ...last, text: last.text + msg.delta };
              return next;
            }
            streamingRef.current = true;
            return [...next, { kind: "assistant", text: msg.delta, timestamp: messageTimestamp() }];
          });
          break;
        case "assistant_reset":
          if (isStaleEvent(msg)) break;
          if (streamingRef.current) {
            // Drop the partial answer; the retried stream re-sends it whole.
            streamingRef.current = false;
            setItems((prev) =>
              prev[prev.length - 1]?.kind === "assistant" ? prev.slice(0, -1) : prev,
            );
          }
          break;
        case "assistant_message": {
          const wasStreaming = streamingRef.current;
          streamingRef.current = false;
          if (!msg.text.trim()) {
            break;
          }
          setItems((prev) => {
            const last = prev[prev.length - 1];
            if (last?.kind === "assistant") {
              // The canonical message replaces the delta-accumulated text
              // (they can differ slightly after sanitization) instead of
              // duplicating it.
              if (wasStreaming || last.text === msg.text) {
                const next = [...prev];
                next[next.length - 1] = { ...last, text: msg.text };
                return next;
              }
            }
            return [...prev, { kind: "assistant", text: msg.text, timestamp: messageTimestamp() }];
          });
          break;
        }
        case "tool_started":
          if (isStaleEvent(msg)) break;
          streamingRef.current = false;
          setItems((prev) => {
            const receivedAt = Date.now();
            return [...prev, {
              kind: "tool",
              id: msg.id,
              name: msg.name,
              args: msg.args,
              filePath: msg.filePath,
              status: "running",
              startedAt: perceivedToolStart(prev, receivedAt),
            }];
          });
          break;
        case "tool_completed":
          if (isStaleEvent(msg)) break;
          setItems((prev) => {
            let matched = false;
            const completedAt = Date.now();
            const next = prev.map((it) => {
              if (
                it.kind === "tool" &&
                (it.id === msg.id ||
                  (!msg.id && it.name === msg.name && it.status === "running"))
              ) {
                matched = true;
                return {
                  ...it,
                  status: "done" as const,
                  success: msg.success,
                  output: msg.output,
                  filePath: msg.filePath || it.filePath,
                  completedAt,
                  durationMs: it.startedAt === undefined
                    ? undefined
                    : completedAt - it.startedAt,
                };
              }
              return it;
            });
            // tool_skipped (and similar) may arrive with no prior tool_started
            if (!matched) {
              const startedAt = perceivedToolStart(prev, completedAt);
              next.push({
                kind: "tool",
                id: msg.id || msg.name,
                name: msg.name,
                status: "done",
                success: msg.success,
                output: msg.output,
                filePath: msg.filePath,
                startedAt,
                completedAt,
                durationMs: completedAt - startedAt,
              });
            }
            return next;
          });
          break;
        case "permission_required":
          setItems((prev) => {
            if (prev.some((it) => it.kind === "permission" && it.requestId === msg.requestId)) {
              return prev;
            }
            return [
              ...prev,
              {
                kind: "permission",
                requestId: msg.requestId,
                tool: msg.tool,
                filePath: msg.filePath,
                command: msg.command,
                reason: msg.reason,
              },
            ];
          });
          break;
        case "ask_user_required":
          setItems((prev) => {
            if (prev.some((it) => it.kind === "ask" && it.requestId === msg.requestId)) {
              return prev;
            }
            return [
              ...prev,
              {
                kind: "ask",
                requestId: msg.requestId,
                question: msg.question,
                secret: msg.secret,
                command: msg.command,
                draft: "",
              },
            ];
          });
          break;
        case "plan_approval_required":
          setItems((prev) => {
            if (prev.some((it) => it.kind === "plan_approval" && it.requestId === msg.requestId)) {
              return prev;
            }
            return [
              ...prev,
              {
                kind: "plan_approval",
                requestId: msg.requestId,
                planText: msg.planText || "",
              },
            ];
          });
          break;
        case "plan_approved":
          setMode(msg.mode || "auto");
          setGoalMode(false);
          break;
        case "file_changed":
          if (isStaleEvent(msg)) break;
          if (msg.path) {
            setItems((prev) => [
              ...prev,
              {
                kind: "file",
                path: msg.path,
                snapshotId: msg.snapshotId,
                snapshotRel: msg.snapshotRel,
              },
            ]);
          }
          break;
        case "efficiency": {
          if (isStaleEvent(msg) || !msg.efficiency) break;
          runUsageRef.current = { ...runUsageRef.current, efficiency: msg.efficiency };
          setUsage((previous) => ({ ...previous, efficiency: msg.efficiency }));
          break;
        }
        case "usage": {
          if (isStaleEvent(msg)) break;
          // Never treat missing lastInputTokens as promptTokens — the latter is
          // run-cumulative and would inflate the context meter after multi-round loops.
          const next = {
            promptTokens: msg.promptTokens,
            completionTokens: msg.completionTokens,
            totalTokens: msg.totalTokens,
            efficiency: msg.efficiency ?? runUsageRef.current?.efficiency,
            cachedInputTokens: msg.cachedInputTokens,
            cacheCreationTokens: msg.cacheCreationTokens,
            lastInputTokens:
              msg.lastInputTokens ?? runUsageRef.current?.lastInputTokens,
            requestCount: msg.requestCount ?? runUsageRef.current?.requestCount,
            maxInputTokens:
              msg.maxInputTokens ?? runUsageRef.current?.maxInputTokens,
            longContextRequestCount:
              msg.longContextRequestCount ??
              runUsageRef.current?.longContextRequestCount,
            nextPromptEstTokens:
              msg.nextPromptEstTokens ?? runUsageRef.current?.nextPromptEstTokens,
            runCostUsd: msg.runCostUsd ?? runUsageRef.current?.runCostUsd,
            ttftMs: msg.ttftMs ?? runUsageRef.current?.ttftMs,
            avgTtftMs: msg.avgTtftMs ?? runUsageRef.current?.avgTtftMs,
            decodeTps: msg.decodeTps ?? runUsageRef.current?.decodeTps,
            steadyDecodeTps:
              msg.steadyDecodeTps ?? runUsageRef.current?.steadyDecodeTps,
            maxStepMs: msg.maxStepMs ?? runUsageRef.current?.maxStepMs,
            cacheHitRatio:
              msg.cacheHitRatio ?? runUsageRef.current?.cacheHitRatio,
          };
          runUsageRef.current = next;
          setUsage(next);
          break;
        }
        case "compact_progress": {
          setCompactPhase(msg.phase || undefined);
          if (msg.phase === "end" || msg.phase === "failed" || msg.phase === "dropped") {
            window.setTimeout(() => setCompactPhase(undefined), 2500);
          }
          break;
        }
        case "pinned": {
          if (msg.chatId && msg.chatId !== chatIdRef.current) break;
          setPinnedText(msg.text || "");
          setPinnedAllConversations(Boolean(msg.allConversations));
          // Do not clobber an edit in flight — the host echoes on every save,
          // and the user may already be typing the next revision.
          setPinnedEditing((editing) => {
            if (!editing) {
              setPinnedDraft(msg.text || "");
              setPinnedDraftAllConversations(Boolean(msg.allConversations));
            }
            return editing;
          });
          break;
        }
        case "jobs": {
          setJobs(msg.jobs || []);
          // Auto-close once nothing is left to watch, but never yank the panel
          // away while a job the user may want to inspect is still listed.
          if (!(msg.jobs || []).length) setJobsOpen(false);
          break;
        }
        case "job_output": {
          setJobDetail(msg.job);
          setJobsOpen(true);
          break;
        }
        case "checkpoint": {
          if (msg.sha) {
            setCheckpoints((prev) => {
              const next = [
                {
                  sha: msg.sha,
                  tool: msg.tool,
                  phase: msg.phase,
                  label: msg.label,
                  message_count: msg.messageCount,
                  ts: msg.ts ?? Math.floor(Date.now() / 1000),
                },
                ...prev.filter((r) => r.sha !== msg.sha),
              ];
              return next.slice(0, 30);
            });
          }
          break;
        }
        case "checkpoints": {
          setCheckpoints(msg.checkpoints || []);
          if (msg.open !== false && checkpointsIntentRef.current) {
            setCheckpointsOpen(true);
          }
          break;
        }
        case "hunks": {
          setHunks(msg.hunks || []);
          if (msg.open !== false && hunksIntentRef.current) setHunksOpen(true);
          break;
        }
        case "rewind": {
          setRewindSnaps(msg.snapshots || []);
          if (msg.open !== false && rewindIntentRef.current) setRewindOpen(true);
          break;
        }
        case "done": {
          if (isStaleEvent(msg)) break;
          setBusy(false);
          streamingRef.current = false;
          markStalePlanApprovals(setItems);
          let finalUsage = runUsageRef.current;
          let serverSession: number | undefined = msg.sessionCostUsd;
          let serverRun: number | undefined = msg.runCostUsd;
          if (msg.usage && typeof msg.usage === "object") {
            const u = msg.usage as Record<string, number>;
            // prompt_tokens = run-cumulative (sum of rounds). last_input_tokens =
            // size of the latest LLM request — that alone drives the context %.
            const lastIn =
              typeof u.last_input_tokens === "number" && u.last_input_tokens > 0
                ? u.last_input_tokens
                : runUsageRef.current?.lastInputTokens;
            finalUsage = {
              promptTokens: u.prompt_tokens,
              completionTokens: u.completion_tokens,
              totalTokens: u.total_tokens,
              efficiency: normalizeEfficiency((msg.usage as Record<string, unknown>).efficiency) ?? runUsageRef.current?.efficiency,
              cachedInputTokens: u.cached_input_tokens ?? u.cache_read_tokens,
              cacheCreationTokens: u.cache_creation_tokens ?? u.cache_write_tokens,
              lastInputTokens: lastIn,
              requestCount: u.request_count,
              maxInputTokens: u.max_input_tokens,
              longContextRequestCount: u.long_context_request_count,
              nextPromptEstTokens: u.next_prompt_est_tokens,
              runCostUsd:
                typeof u.run_cost_usd === "number" ? u.run_cost_usd : undefined,
            };
            runUsageRef.current = finalUsage;
            setUsage(finalUsage);
            if (typeof u.session_cost_usd === "number") {
              serverSession = u.session_cost_usd;
            }
            if (typeof u.run_cost_usd === "number") {
              serverRun = u.run_cost_usd;
            }
          }
          commitRunCost(finalUsage, serverSession);
          const runCost =
            serverRun ??
            estimateCostUsd(
              modelRef.current,
              finalUsage.promptTokens || 0,
              finalUsage.completionTokens || 0,
              modelMetaRef.current,
              String(settingsRef.current.provider || ""),
              finalUsage.cachedInputTokens || 0,
              finalUsage.cacheCreationTokens || 0,
              threadModelRouteRef.current?.fast_mode === true,
            );
          setItems((prev) => [
            ...prev.filter(
              (it) =>
                it.kind !== "status" ||
                it.text.startsWith("⚠") ||
                isTurnTerminal("status", it.text),
            ),
            {
              kind: "status",
              text: `${formatCompletionStatus(msg.status)}${msg.iterations != null ? ` · ${msg.iterations} iters` : ""}${
                runCost != null ? ` · run ~${formatUsd(runCost)}` : ""
              }`,
            },
          ]);
          break;
        }
        case "error":
          if (isStaleEvent(msg)) break;
          setBusy(false);
          streamingRef.current = false;
          pendingForkRef.current = false;
          // Keep stale transcript content ineligible after a failed switch.
          transcriptLoadingRef.current = transcriptLoadingRef.current &&
            chatIdRef.current !== draftOwnerBeforeNavRef.current;
          if (draftOwnerRef.current === undefined && draftOwnerBeforeNavRef.current) {
            draftOwnerRef.current = draftOwnerBeforeNavRef.current;
          }
          draftOwnerBeforeNavRef.current = undefined;
          markStalePlanApprovals(setItems);
          commitRunCost(runUsageRef.current);
          // A failed settings save posts type:"error" without saveOutcome —
          // clear the sticky pending patch so later Settings edits can save.
          if (pendingSettingsPatch.current) {
            pendingSettingsPatch.current = null;
            inflightSettingsKey.current = "";
            settingsAutosaveReady.current = true;
          }
          if (msg.message === "cancelled") {
            setItems((prev) => [...prev, { kind: "status", text: "Cancelled" }]);
          } else {
            setItems((prev) => [...prev, { kind: "error", text: msg.message }]);
          }
          break;
        case "cancelled":
          if (isStaleEvent(msg)) break;
          setBusy(false);
          streamingRef.current = false;
          pendingForkRef.current = false;
          // Keep stale transcript content ineligible after a failed switch.
          transcriptLoadingRef.current = transcriptLoadingRef.current &&
            chatIdRef.current !== draftOwnerBeforeNavRef.current;
          if (draftOwnerRef.current === undefined && draftOwnerBeforeNavRef.current) {
            draftOwnerRef.current = draftOwnerBeforeNavRef.current;
          }
          draftOwnerBeforeNavRef.current = undefined;
          markStalePlanApprovals(setItems);
          commitRunCost(runUsageRef.current);
          setItems((prev) => [...prev, { kind: "status", text: "Cancelled" }]);
          break;
        case "bug_report_screenshot":
          setBugReportBusy(false);
          if (msg.ok && msg.screenshot) {
            setBugReportShots((prev) => [...prev, msg.screenshot!].slice(0, 6));
            setBugReportStatus("Screenshot attached");
          } else {
            setBugReportStatus(msg.detail || "Screenshot cancelled");
          }
          break;
        case "bug_report_result":
          setBugReportBusy(false);
          setBugReportStatus(msg.detail || (msg.ok ? "Sent" : "Failed"));
          if (msg.ok) {
            setBugReportText("");
            setBugReportShots([]);
            setTimeout(() => setBugReportOpen(false), 800);
          }
          break;
        case "dictation_focus":
          if (msg.target === "bug_report") {
            bugReportTextareaRef.current?.focus();
          } else {
            textareaRef.current?.focus();
          }
          break;
        case "dictation_state":
          if (msg.target === "bug_report") {
            setBugReportDictating(msg.recording);
            if (msg.detail) setBugReportStatus(msg.detail);
          } else {
            setDictating(msg.recording);
          }
          break;
        case "dictation_result": {
          const piece = msg.text.trim();
          if (!piece) break;
          if (msg.target === "bug_report") {
            setBugReportText((prev) => {
              const sep = prev && !/\s$/.test(prev) ? " " : "";
              return `${prev}${sep}${piece}`;
            });
            setBugReportStatus("Transcribed");
          } else {
            recordHumanInput(piece, chatIdRef.current);
            setDraft((prev) => {
              const sep = prev && !/\s$/.test(prev) ? " " : "";
              return `${prev}${sep}${piece}${piece.endsWith(" ") ? "" : " "}`;
            });
          }
          break;
        }
        case "dictation_error":
          if (msg.target === "bug_report") {
            setBugReportDictating(false);
            setBugReportStatus(msg.detail);
          } else {
            setDictating(false);
            setItems((prev) => [
              ...prev,
              { kind: "status", text: msg.detail },
            ]);
          }
          break;
        case "chat_attention":
          setChatAttention((prev) => {
            const next = new Map(prev);
            if (msg.clear) {
              next.delete(msg.chatId);
            } else {
              next.set(msg.chatId, msg.reason || "pending");
            }
            return next;
          });
          break;
        default:
          break;
      }
    };
    window.addEventListener("message", onMessage);
    post({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, [replaceSideChat]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    threadModelRouteRef.current = threadModelRoute;
  }, [threadModelRoute]);

  useEffect(() => {
    const root = messagesRef.current;
    if (!root || panel !== "chat" || !humanTimingEnabled) return;
    const tracker = installThreadReading(root, () => readingContextRef.current,
      (id, active, background) => post({ type: "human_reading", chatId: id, active, background }));
    readingTrackerRef.current = tracker;
    return () => {
      tracker.dispose();
      readingTrackerRef.current = undefined;
    };
  }, [panel, chatId, humanTimingEnabled]);

  useEffect(() => {
    if (!readingRequest || readingRequest.chatId !== chatId || panel !== "chat" ||
        transcriptLoadingRef.current) return;
    // A restore, first streamed message, or focus return alone is not evidence of reading.
    if (items.length && humanTimingEnabled) readingTrackerRef.current?.open();
    setReadingRequest(undefined);
  }, [readingRequest, chatId, panel, items, humanTimingEnabled]);

  useEffect(() => {
    const el = messagesRef.current;
    if (!el) {
      return;
    }
    const onScroll = () => {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      stickToBottomRef.current = gap < 96;
      updateActiveQueryFromViewport();
    };
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [panel, updateActiveQueryFromViewport]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(updateActiveQueryFromViewport);
    return () => window.cancelAnimationFrame(frame);
  }, [items, renderWindow, updateActiveQueryFromViewport]);

  useEffect(() => {
    if (!pendingQueryJump) return;
    const target = queryNodesRef.current.get(pendingQueryJump.eventIndex);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    if (queryJumpAnimationTimerRef.current) {
      clearTimeout(queryJumpAnimationTimerRef.current);
    }
    target.classList.remove("query-jump-target");
    // Restart the highlight when the user selects the same query twice.
    void target.offsetWidth;
    target.classList.add("query-jump-target");
    queryJumpAnimationTimerRef.current = setTimeout(() => {
      target.classList.remove("query-jump-target");
      queryJumpAnimationTimerRef.current = undefined;
    }, 900);
    setActiveQueryEventIndex(pendingQueryJump.eventIndex);
    setPendingQueryJump(undefined);
  }, [items, pendingQueryJump, renderWindow]);

  useEffect(() => () => {
    if (queryJumpAnimationTimerRef.current) {
      clearTimeout(queryJumpAnimationTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (!stickToBottomRef.current) {
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [items]);

  useEffect(() => {
    if (!bugReportOpen) {
      return;
    }
    const t = window.setTimeout(() => bugReportTextareaRef.current?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") {
        return;
      }
      e.preventDefault();
      if (bugReportDictating) {
        post({ type: "dictation_toggle", target: "bug_report" });
      }
      setBugReportDictating(false);
      setBugReportOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("keydown", onKey);
    };
  }, [bugReportOpen, bugReportDictating]);

  useEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const data = ev.data;
      if (data && data.type === "view_hidden" && dictating) {
        post({ type: "dictation_toggle", target: "composer" });
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [dictating]);

  useEffect(() => {
    window.clearTimeout(persistTimer.current);
    persistTimer.current = window.setTimeout(() => {
      post({
        type: "persist",
        draft,
        mode,
        chatId: draftOwnerRef.current,
        autoApprove,
        interaction,
        caveman,
        goal: goalMode,
      });
    }, 400);
    return () => window.clearTimeout(persistTimer.current);
  }, [draft, mode, chatId, autoApprove, interaction, caveman, goalMode]);

  // Debounced autosave — only when local settings differ from last *confirmed*
  // commit. Do not optimistically commit before the host replies (that blocked
  // retries when a stale echo was ignored).
  useEffect(() => {
    if (!settingsAutosaveReady.current) {
      return;
    }
    if (skipSettingsAutosave.current) {
      skipSettingsAutosave.current = false;
      return;
    }
    const key = settingsSaveKey(settings);
    if (
      !key ||
      key === committedSettingsKey.current ||
      key === inflightSettingsKey.current
    ) {
      return;
    }
    window.clearTimeout(settingsSaveTimer.current);
    settingsSaveTimer.current = window.setTimeout(() => {
      const patch = normalizeSettingsForSave(settings);
      const keyNow = settingsSaveKey(settings);
      if (
        !keyNow ||
        keyNow === committedSettingsKey.current ||
        keyNow === inflightSettingsKey.current
      ) {
        return;
      }
      inflightSettingsKey.current = keyNow;
      pendingSettingsPatch.current = patch;
      setVerifyMsg("Saving…");
      postSettingsSave(patch, settings);
      // If the host never confirms, clear inflight so a later effect can retry.
      window.setTimeout(() => {
        if (inflightSettingsKey.current === keyNow && pendingSettingsPatch.current) {
          inflightSettingsKey.current = "";
        }
      }, 15_000);
    }, 500);
    return () => window.clearTimeout(settingsSaveTimer.current);
  }, [settings, postSettingsSave]);

  useEffect(() => {
    if (panel !== "history") {
      setOpenChatMenuId(undefined);
      setOpenGroupMenuId(undefined);
      setPendingDeleteChatId(undefined);
      setSelectedChatIds(new Set());
      setSelectionAnchorChatId(undefined);
      setPendingBulkDelete(false);
      return;
    }
    window.clearTimeout(historySearchTimer.current);
    setHistorySearching(true);
    historySearchTimer.current = window.setTimeout(() => {
      post({ type: "search_chats", query: historyQuery });
      setHistorySearching(false);
    }, 250);
    return () => window.clearTimeout(historySearchTimer.current);
  }, [historyQuery, panel]);

  const hiddenSideChatIds = useMemo(
    () => new Set(Object.values(sideChats).map((entry) => entry.chatId)),
    [sideChats],
  );
  const visibleChats = useMemo(
    () => chats.filter((c) => !c.archived && !hiddenSideChatIds.has(c.id)),
    [chats, hiddenSideChatIds],
  );
  const pinnedChats = useMemo(
    () => visibleChats.filter((c) => c.pinned),
    [visibleChats],
  );
  const knownGroupIds = useMemo(
    () => new Set(chatGroups.map((group) => group.id)),
    [chatGroups],
  );
  const regularChats = useMemo(
    () => visibleChats.filter((c) =>
      !c.pinned && (!c.group_id || !knownGroupIds.has(c.group_id))),
    [knownGroupIds, visibleChats],
  );
  const groupedChats = useMemo(
    () => new Map(chatGroups.map((group) => [
      group.id,
      visibleChats.filter((chat) => chat.group_id === group.id),
    ])),
    [chatGroups, visibleChats],
  );
  const archivedChats = useMemo(
    () => chats.filter((c) => c.archived && !hiddenSideChatIds.has(c.id)),
    [chats, hiddenSideChatIds],
  );
  const orderedHistoryChats = useMemo(
    () => {
      const seen = new Set<string>();
      return [
        ...pinnedChats,
        ...chatGroups.flatMap((group) => groupedChats.get(group.id) || []),
        ...regularChats,
        ...archivedChats,
      ].filter((chat) => {
        if (seen.has(chat.id)) return false;
        seen.add(chat.id);
        return true;
      });
    },
    [archivedChats, chatGroups, groupedChats, pinnedChats, regularChats],
  );
  const openThreadSections = useMemo(() => {
    const sections: Array<{ key: string; label: string; tabs: ConversationTab[] }> = [];
    const pinned = openConversationTabs.filter((tab) => tab.pinned);
    if (pinned.length) sections.push({ key: "pinned", label: "Pinned", tabs: pinned });
    for (const group of chatGroups) {
      const tabs = openConversationTabs.filter((tab) => !tab.pinned && tab.groupId === group.id);
      if (tabs.length) sections.push({ key: `group:${group.id}`, label: group.name, tabs });
    }
    const ungrouped = openConversationTabs.filter(
      (tab) => !tab.pinned && (!tab.groupId || !knownGroupIds.has(tab.groupId)),
    );
    if (ungrouped.length) sections.push({ key: "ungrouped", label: "Ungrouped", tabs: ungrouped });
    return sections;
  }, [chatGroups, knownGroupIds, openConversationTabs]);
  const openThreadsActivity = useMemo(() => threadActivity(
    openConversationTabs.some((tab) => chatAttention.has(tab.id)),
    openConversationTabs.some((tab) => unreadChatIds.has(tab.id)),
    false,
  ), [chatAttention, openConversationTabs, unreadChatIds]);
  const selectedChats = useMemo(
    () => orderedHistoryChats.filter((chat) => selectedChatIds.has(chat.id)),
    [orderedHistoryChats, selectedChatIds],
  );
  const allSelectedPinned = selectedChats.length > 0 && selectedChats.every((chat) => chat.pinned);
  const allSelectedArchived = selectedChats.length > 0 && selectedChats.every((chat) => chat.archived);

  useEffect(() => {
    const available = new Set(chats.map((chat) => chat.id));
    setSelectedChatIds((previous) => {
      const next = new Set([...previous].filter((id) => available.has(id)));
      return next.size === previous.size ? previous : next;
    });
    setSelectionAnchorChatId((previous) => previous && available.has(previous) ? previous : undefined);
  }, [chats]);

  useEffect(() => {
    if (selectedChats.length === 0) {
      setPendingBulkDelete(false);
    }
  }, [selectedChats.length]);

  const clearHistorySelection = () => {
    setSelectedChatIds(new Set());
    setSelectionAnchorChatId(undefined);
    setPendingBulkDelete(false);
  };

  /** Save before navigation instead of waiting for the debounce: switching
   *  threads cancels that timer and used to lose the last typed characters. */
  const persistDraftNow = (
    value = draft,
    ownerChatId = draftOwnerRef.current,
  ) => {
    if (!ownerChatId) return;
    post({
      type: "persist",
      draft: value,
      mode,
      chatId: ownerChatId,
      autoApprove,
      interaction,
      caveman,
      goal: goalMode,
    });
  };

  /** Flush the current composer, then drop ownership until restore (or error) lands. */
  const beginDraftHandoff = () => {
    endHumanInput();
    readingTrackerRef.current?.pause();
    setReadingRequest(undefined);
    transcriptLoadingRef.current = true;
    persistDraftNow();
    draftOwnerBeforeNavRef.current = draftOwnerRef.current;
    draftOwnerRef.current = undefined;
    setComposerPreviewCollapsed(false);
  };

  const clearDraft = () => {
    setDraft("");
    persistDraftNow("");
    endHumanInput();
    setComposerPreviewCollapsed(false);
  };

  const handleHistoryChatClick = (event: ReactMouseEvent<HTMLButtonElement>, c: ChatSummary) => {
    const toggle = historySelectionMode || event.metaKey || event.ctrlKey;
    setOpenChatMenuId(undefined);
    setPendingDeleteChatId(undefined);
    setPendingBulkDelete(false);

    if (event.shiftKey) {
      const targetIndex = orderedHistoryChats.findIndex((item) => item.id === c.id);
      const anchorIndex = selectionAnchorChatId
        ? orderedHistoryChats.findIndex((item) => item.id === selectionAnchorChatId)
        : -1;
      if (targetIndex >= 0 && anchorIndex >= 0) {
        const start = Math.min(anchorIndex, targetIndex);
        const end = Math.max(anchorIndex, targetIndex);
        setSelectedChatIds((previous) => {
          const next = toggle ? new Set(previous) : new Set<string>();
          for (const item of orderedHistoryChats.slice(start, end + 1)) {
            next.add(item.id);
          }
          return next;
        });
      } else {
        setSelectedChatIds(new Set([c.id]));
        setSelectionAnchorChatId(c.id);
      }
      return;
    }

    setSelectionAnchorChatId(c.id);
    if (toggle) {
      setSelectedChatIds((previous) => {
        const next = new Set(previous);
        if (next.has(c.id)) next.delete(c.id);
        else next.add(c.id);
        return next;
      });
      return;
    }

    setSelectedChatIds(new Set());
    acknowledgeUnread(c.id);
    pendingNewChatRef.current = false;
    // Change the routing guard immediately; waiting for React's effect leaves
    // a window where events from the old chat can enter the new transcript.
    setOpenConversationTabs((previous) => upsertConversationTab(previous, c.id, chats));
    showPanel("chat");
    beginDraftHandoff();
    setReadingRequest({ chatId: c.id });
    chatIdRef.current = c.id;
    setChatId(c.id);
    setBusy(Boolean(c.running));
    post({ type: "select_chat", chatId: c.id });
  };

  const selectConversationTab = (tab: ConversationTab) => {
    setThreadsPopoverOpen(false);
    setThreadsPopoverPinned(false);
    pendingNewChatRef.current = false;
    acknowledgeUnread(tab.id);
    showPanel("chat");
    setOpenConversationTabs((previous) =>
      upsertConversationTab(previous, tab.id, chats, tab.title),
    );
    if (tab.id === chatIdRef.current) {
      setReadingRequest({ chatId: tab.id });
      return;
    }
    beginDraftHandoff();
    setReadingRequest({ chatId: tab.id });
    chatIdRef.current = tab.id;
    setChatId(tab.id);
    setBusy(Boolean(tab.running));
    post({ type: "select_chat", chatId: tab.id });
  };

  const closeConversationTab = (closingId: string) => {
    const closingIndex = openConversationTabs.findIndex((tab) => tab.id === closingId);
    if (closingIndex < 0) return;
    const remaining = openConversationTabs.filter((tab) => tab.id !== closingId);
    setOpenConversationTabs(remaining);
    if (remaining.length === 0) {
      setThreadsPopoverOpen(false);
      setThreadsPopoverPinned(false);
    }
    if (chatIdRef.current !== closingId) return;
    const replacement = remaining[Math.min(closingIndex, remaining.length - 1)];
    if (replacement) {
      pendingNewChatRef.current = false;
      beginDraftHandoff();
      chatIdRef.current = replacement.id;
      setChatId(replacement.id);
      setBusy(Boolean(replacement.running));
      showPanel("chat");
      setReadingRequest({ chatId: replacement.id });
      post({ type: "select_chat", chatId: replacement.id });
    } else {
      persistDraftNow();
      draftOwnerRef.current = undefined;
      draftOwnerBeforeNavRef.current = undefined;
      chatIdRef.current = undefined;
      setChatId(undefined);
      showPanel("history");
      post({ type: "deselect_chat" });
    }
  };

  const closeAllConversationTabs = () => {
    persistDraftNow();
    draftOwnerRef.current = undefined;
    draftOwnerBeforeNavRef.current = undefined;
    setOpenConversationTabs([]);
    setThreadsPopoverOpen(false);
    setThreadsPopoverPinned(false);
    chatIdRef.current = undefined;
    setChatId(undefined);
    showPanel("history");
    post({ type: "deselect_chat" });
  };

  const toggleConversationTabPin = (tab: ConversationTab) => {
    const pinned = !tab.pinned;
    setOpenConversationTabs((previous) =>
      previous.map((candidate) =>
        candidate.id === tab.id ? { ...candidate, pinned } : candidate,
      ),
    );
    post({ type: "pin_chat", chatId: tab.id, pinned });
  };

  const beginRenameChat = (chat: ChatSummary) => {
    setRenamingChatId(chat.id);
    setRenameDraft(chat.title || chat.id);
    setOpenChatMenuId(undefined);
    setPendingDeleteChatId(undefined);
  };

  const submitRenameChat = () => {
    const title = renameDraft.trim();
    if (!renamingChatId || !title) {
      setRenamingChatId(undefined);
      setRenameDraft("");
      return;
    }
    post({ type: "rename_chat", chatId: renamingChatId, title });
    setRenamingChatId(undefined);
    setRenameDraft("");
  };

  const createHistoryGroup = () => {
    post({ type: "create_chat_group" });
  };

  const renameHistoryGroup = (group: ChatGroup) => {
    post({ type: "rename_chat_group", groupId: group.id });
    setOpenGroupMenuId(undefined);
  };

  const deleteHistoryGroup = (group: ChatGroup) => {
    post({ type: "delete_chat_group", groupId: group.id });
    setOpenGroupMenuId(undefined);
  };

  const moveChatsToGroup = (chatIds: string[], groupId: string | null) => {
    if (!chatIds.length) return;
    post({ type: "move_chats_to_group", chatIds: [...new Set(chatIds)], groupId });
  };

  const reorderHistoryGroup = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    const ids = chatGroups.map((group) => group.id);
    const sourceIndex = ids.indexOf(sourceId);
    const targetIndex = ids.indexOf(targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    ids.splice(sourceIndex, 1);
    ids.splice(targetIndex, 0, sourceId);
    setChatGroups(ids.map((id) => chatGroups.find((group) => group.id === id)!));
    post({ type: "reorder_chat_groups", groupIds: ids });
  };

  // Goal / Plan / Act is the primary control.
  // Goal = Act permissions + goal_mode (planner→verify→strategist).
  // Plan = read-only. Act = execute with auto-approve toggles.
  // Interactive / Auto: Plan always forces Interactive.
  const workMode: "goal" | "plan" | "act" =
    goalMode ? "goal" : mode === "read_only" ? "plan" : "act";
  const planAct: "plan" | "act" = workMode === "plan" ? "plan" : "act";
  const effectiveInteraction: InteractionStyle =
    planAct === "plan" ? "interactive" : interaction;
  const actModeForAccess = (): AgentMode =>
    settings.allow_full_access ? "full_access" : "auto";
  const setWorkMode = (next: "goal" | "plan" | "act") => {
    if (next === "goal") {
      setGoalMode(true);
      setMode("auto");
      post({ type: "set_mode", mode: "auto" });
      post({ type: "set_goal", goal: true });
      return;
    }
    setGoalMode(false);
    post({ type: "set_goal", goal: false });
    const nextMode: AgentMode =
      next === "plan" ? "read_only" : actModeForAccess();
    setMode(nextMode);
    post({ type: "set_mode", mode: nextMode });
    if (next === "plan") {
      setInteraction("interactive");
      post({ type: "set_interaction", interaction: "interactive" });
    }
  };
  const setInteractionStyle = (next: InteractionStyle) => {
    if (planAct === "plan") {
      return;
    }
    setInteraction(next);
    post({ type: "set_interaction", interaction: next });
  };
  const toggleApprove = (key: keyof AutoApprove) =>
    setAutoApprove((a) => ({ ...a, [key]: !a[key] }));
  /** Persist one setting straight away — composer toggles have no Save button. */
  const commitSetting = (key: string, value: unknown) => {
    const nextSettings: Record<string, unknown> = { ...settings, [key]: value };
    skipSettingsAutosave.current = true;
    settingsRef.current = nextSettings;
    setSettings(nextSettings);
    const patch = normalizeSettingsForSave(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    pendingSettingsPatch.current = patch;
    postSettingsSave(patch, nextSettings);
  };
  const setAllowFullAccess = (on: boolean) => {
    commitSetting("allow_full_access", on);
    if (on) {
      // Full access = auto-approve edits/commands + OS sandbox off (sidecar).
      // full_access short-circuits the tool gate entirely, so ctx is on too —
      // leaving its box clear would misreport what the agent may do.
      setAutoApprove((a) => ({ ...a, edit: true, execute: true, ctx: true }));
      if (workMode !== "plan") {
        setMode("full_access");
        post({ type: "set_mode", mode: "full_access" });
      }
    } else if (mode === "full_access") {
      setMode("auto");
      post({ type: "set_mode", mode: "auto" });
    }
  };

  const keepSkillFolder = (folderPath: string) => {
    setSettings((s) => {
      const dirs = asStringList(s.skill_dirs);
      const ignored = asStringList(s.skill_ignore_dirs).filter((d) => d !== folderPath);
      return {
        ...s,
        skill_dirs: dirs.includes(folderPath) ? dirs : [...dirs, folderPath],
        skill_ignore_dirs: ignored,
      };
    });
  };

  const removeSkillFolder = (folderPath: string, origin: string) => {
    setSettings((s) => {
      const dirs = asStringList(s.skill_dirs).filter((d) => d !== folderPath);
      if (origin === "registered") {
        return { ...s, skill_dirs: dirs };
      }
      const ignored = asStringList(s.skill_ignore_dirs);
      return {
        ...s,
        skill_dirs: dirs,
        skill_ignore_dirs: ignored.includes(folderPath)
          ? ignored
          : [...ignored, folderPath],
      };
    });
  };

  const restoreIgnoredFolder = (folderPath: string) => {
    setSettings((s) => ({
      ...s,
      skill_ignore_dirs: asStringList(s.skill_ignore_dirs).filter((d) => d !== folderPath),
    }));
  };

  const excludeSkill = (name: string) => {
    setSettings((s) => {
      const excluded = asStringList(s.skill_exclude);
      return {
        ...s,
        skill_exclude: excluded.includes(name) ? excluded : [...excluded, name],
      };
    });
    setSkillsPreview((prev) =>
      prev
        ? {
            ...prev,
            skills: prev.skills.map((sk) =>
              sk.name === name ? { ...sk, excluded: true } : sk,
            ),
            excluded: prev.excluded.includes(name)
              ? prev.excluded
              : [...prev.excluded, name],
          }
        : prev,
    );
  };

  const keepSkill = (name: string, sourceDir?: string) => {
    setSettings((s) => {
      const excluded = asStringList(s.skill_exclude).filter((n) => n !== name);
      const next: Record<string, unknown> = { ...s, skill_exclude: excluded };
      if (sourceDir) {
        const dirs = asStringList(s.skill_dirs);
        const ignored = asStringList(s.skill_ignore_dirs).filter((d) => d !== sourceDir);
        next.skill_dirs = dirs.includes(sourceDir) ? dirs : [...dirs, sourceDir];
        next.skill_ignore_dirs = ignored;
      }
      return next;
    });
    setSkillsPreview((prev) =>
      prev
        ? {
            ...prev,
            skills: prev.skills.map((sk) =>
              sk.name === name ? { ...sk, excluded: false } : sk,
            ),
            excluded: prev.excluded.filter((n) => n !== name),
          }
        : prev,
    );
  };

  const threadSettings: Record<string, unknown> = threadModelRoute
    ? {
        ...settings,
        // Endpoint, TLS and credentials are workspace configuration. Strip
        // legacy route fields here too, so an already-open old chat cannot
        // temporarily override a configured proxy before sidecar migration.
        ...modelRouteForSettings(threadModelRoute),
      }
    : settings;
  const selectedProvider = String(threadSettings.provider || "auto");
  const threadProviderMenuValue = providerSelectValue(threadSettings);
  const providerMenuValue = providerSelectValue(settings);
  const keyFlags = {
    openai: hasOpenAIKey,
    anthropic: hasAnthropicKey,
    gemini: hasGeminiKey,
    xai: hasXaiKey,
    // Fallback catalog only: any Bedrock-related cred makes the parent row exist;
    // expandBedrockProviderChoices splits IAM vs Mantle vs BAG availability.
    bedrock: hasBedrockKey || hasAwsCreds,
  };
  const providerCatalog = (() => {
    const base = providers.length
      ? providers
      : applyKeyFlagsToFallback(FALLBACK_PROVIDERS, keyFlags);
    // Distinct Provider rows for IAM / Mantle / Gateway (saved provider = bedrock).
    const expanded = expandBedrockProviderChoices(base, {
      iam: hasAwsCreds,
      mantle: hasBedrockKey,
      bag: hasBedrockKey,
    });
    // Host SecretStorage / .env wins over a stale sidecar "(no key)" probe.
    return overlayHostKeyAvailability(expanded, {
      openai: hasOpenAIKey,
      anthropic: hasAnthropicKey,
      gemini: hasGeminiKey,
      xai: hasXaiKey,
      iam: hasAwsCreds,
      mantle: hasBedrockKey,
      bag: hasBedrockKey,
    });
  })();
  const modelFilterId =
    selectedProvider === "bedrock" ? threadProviderMenuValue : selectedProvider;
  const allModels = modelsForKeys(
    providerCatalog,
    modelFilterId,
    threadProviderMenuValue.startsWith("bedrock-")
      ? threadProviderMenuValue
      : BEDROCK_SELECT_IAM,
  );
  const settingsProvider = String(settings.provider || "auto");
  const settingsFilterId = settingsProvider === "bedrock" ? providerMenuValue : settingsProvider;
  const providerModels = modelsForKeys(
    providerCatalog,
    settingsFilterId,
    providerMenuValue.startsWith("bedrock-") ? providerMenuValue : BEDROCK_SELECT_IAM,
  );
  const preferredPick = pickPreferredModel(providerCatalog);

  const rawModelId =
    (typeof threadSettings.model === "string" && threadSettings.model) ||
    (model !== "default" ? model : "") ||
    "";
  // Never render a vendor-mismatched leftover (llama3.1 under OpenAI) as the
  // selected option — even for one frame before the persist heal runs.
  const headerProviderId = String(threadSettings.provider || "auto").trim().toLowerCase();
  const activeModelId =
    rawModelId &&
    headerProviderId &&
    headerProviderId !== "auto" &&
    headerProviderId !== "bedrock" &&
    !modelFitsProvider(rawModelId, headerProviderId)
      ? defaultModelForProvider(headerProviderId) || rawModelId
      : rawModelId;
  const activeModelMeta = allModels.find((m) => m.id === activeModelId);
  const headerProviderLabel = effectiveProviderLabel(
    threadSettings,
    activeModelId || model,
    providerCatalog,
  );
  modelRef.current = activeModelId || model;
  modelMetaRef.current = activeModelMeta;
  // Fill a default model only when unset (or a weak race-time auto pick). Wait
  // until host key flags arrive so xAI/Ollama cannot win before OpenAI is known.
  useEffect(() => {
    // Credentials may arrive before persisted settings (or after a failed
    // startup read). Never fill a default until the real snapshot is loaded.
    if (!providerKeysHydrated || typeof settings.model !== "string") return;
    if (preferredModelFilled.current) return;
    const savedModel =
      typeof settings.model === "string" ? settings.model.trim() : "";
    const prov = String(settings.provider || "auto").trim().toLowerCase();
    // Explicit vendor + model: user (or a prior pin) chose — do not rewrite.
    if (savedModel && prov && prov !== "auto") {
      preferredModelFilled.current = true;
      return;
    }
    // auto + a real non-weak model (e.g. gpt-5.6-terra) — keep it.
    if (savedModel && !isWeakAutoDefaultModel(savedModel)) {
      preferredModelFilled.current = true;
      return;
    }
    if (!preferredPick.model) return;
    preferredModelFilled.current = true;
    const nextSettings: Record<string, unknown> = {
      ...settings,
      model: preferredPick.model,
      ...(preferredPick.effort ? { reasoning_effort: preferredPick.effort } : {}),
      // Pin the vendor when the pick came from a keyed provider so provider=auto
      // does not leave the header / sidecar ambiguous (OpenAI key → openai).
      ...("provider" in preferredPick && preferredPick.provider
        ? { provider: preferredPick.provider }
        : {}),
    };
    skipSettingsAutosave.current = true;
    setModel(preferredPick.model);
    setSettings(nextSettings);
    const patch = normalizeSettingsForSave(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    pendingSettingsPatch.current = patch;
    postSettingsSave(patch, nextSettings);
  }, [
    providerKeysHydrated,
    preferredPick.model,
    preferredPick.effort,
    preferredPick.provider,
    post,
    settings,
  ]);

  // Heal leftovers that cannot belong to the selected vendor (Ollama llama3.1
  // after switching to OpenAI). Unlike "missing from catalog", this is a hard
  // mismatch — keeping it produces 404s and a permanent "(unavailable)" header.
  useEffect(() => {
    const prov = String(settings.provider || "auto").trim().toLowerCase();
    const saved =
      typeof settings.model === "string" ? settings.model.trim() : "";
    if (!saved || !prov || prov === "auto" || prov === "bedrock") return;
    if (modelFitsProvider(saved, prov)) return;
    const nextModel = defaultModelForProvider(prov);
    if (!nextModel || nextModel === saved) return;
    const key = `${prov}|${saved}->${nextModel}`;
    if (incompatibleModelHealKey.current === key) return;
    incompatibleModelHealKey.current = key;
    const nextSettings: Record<string, unknown> = {
      ...settings,
      model: nextModel,
    };
    skipSettingsAutosave.current = true;
    settingsRef.current = nextSettings;
    setModel(nextModel);
    setSettings(nextSettings);
    const patch = normalizeSettingsForSave(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    pendingSettingsPatch.current = patch;
    postSettingsSave(patch, nextSettings);
    setProviderSetupMsg(
      `Model "${saved}" does not belong to Provider ${prov} — switched to ${nextModel}.`,
    );
  }, [settings, post]);
  const promptTok = usage.promptTokens || 0;
  const completionTok = usage.completionTokens || 0;
  const cachedTok = usage.cachedInputTokens || 0;
  const cacheCreateTok = usage.cacheCreationTokens || 0;
  const totalTok =
    usage.totalTokens ?? (promptTok || completionTok ? promptTok + completionTok : 0);
  const cacheHitPct =
    promptTok > 0 && cachedTok > 0
      ? Math.round(Math.min(100, (cachedTok / promptTok) * 100))
      : null;
  // Cumulative run input cannot stand in for the latest request's context.
  // Without a last-request sample, leave the meter unavailable.
  const contextTok = usage.lastInputTokens || 0;
  const ctx = contextUsage(activeModelId || model, contextTok);
  const ctxPct = ctx ? Math.round(Math.min(1, ctx.ratio) * 100) : null;
  const lastCheckpointTs = useMemo(() => {
    for (const row of checkpoints) {
      const ts = checkpointTs(row);
      if (ts != null) return ts;
    }
    return undefined;
  }, [checkpoints]);
  useEffect(() => {
    if (lastCheckpointTs == null) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [lastCheckpointTs]);
  const lastCheckpointLabel = formatCheckpointWhen(lastCheckpointTs, nowTick);
  // Prefer server-summed per-request cost (correct for >272K cliff). Fall back
  // to a local estimate on cumulative tokens only when the sidecar omitted it.
  const runCost =
    typeof usage.runCostUsd === "number"
      ? usage.runCostUsd
      : estimateCostUsd(
          activeModelId || model,
          promptTok,
          completionTok,
          activeModelMeta,
          selectedProvider,
          cachedTok,
          cacheCreateTok,
          threadSettings.fast_mode === true,
        );
  // While a run is in flight, include its live estimate in the session total.
  const sessionCostShown =
    sessionCostUsd + (busy && runCost != null ? runCost : 0);

  const persistThreadModelRoute = (route: ModelRoute) => {
    const owner = chatIdRef.current;
    if (!owner) return false;
    threadModelRouteRef.current = route;
    setThreadModelRoute(route);
    setChats((previous) => previous.map((chat) =>
      chat.id === owner ? { ...chat, model_route: route } : chat));
    post({ type: "set_chat_model_route", chatId: owner, modelRoute: route });
    return true;
  };

  const selectThreadProvider = (choice: string) => {
    if (!chatIdRef.current) {
      setProviderSetupMsg("Start a chat before choosing a thread-specific provider.");
      return;
    }
    const region = String(threadSettings.aws_region || settings.aws_region || "").trim()
      || "us-east-1";
    let next: Record<string, unknown> = { ...threadSettings };
    if (choice === "auto") {
      const savedProv = String(settings.provider || "auto").trim();
      const savedMod = String(settings.model || "").trim();
      if (savedProv && savedProv !== "auto" && savedMod) {
        next = {
          ...next,
          provider: savedProv,
          model: savedMod,
          bedrock_mode: String(settings.bedrock_mode || "iam"),
          wire_api: String(settings.wire_api || "auto"),
          reasoning_effort: String(settings.reasoning_effort || ""),
        };
      } else {
        next = {
          ...next,
          provider: ("provider" in preferredPick && preferredPick.provider) || "auto",
          model: preferredPick.model || savedMod || defaultModelForProvider("openai"),
          bedrock_mode: "iam",
          wire_api: "auto",
        };
      }
    } else if (
      choice === BEDROCK_SELECT_IAM ||
      choice === BEDROCK_SELECT_MANTLE ||
      choice === BEDROCK_SELECT_BAG
    ) {
      const mode = choice === BEDROCK_SELECT_MANTLE
        ? "mantle"
        : choice === BEDROCK_SELECT_BAG ? "bag" : "iam";
      const catalogFirst = providerCatalog.find((p) => p.id === choice)?.models?.[0]?.id;
      const nextModel = mode === "mantle"
        ? (catalogFirst || MANTLE_DEFAULT_MODEL)
        : (catalogFirst || "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
      next = {
        ...next,
        provider: "bedrock",
        bedrock_mode: mode,
        aws_region: region,
        wire_api: mode === "mantle" ? mantleWireApiForModel(nextModel) : "auto",
        model: nextModel,
      };
    } else {
      next.provider = choice;
      next.model =
        providerCatalog.find((p) => p.id === choice)?.models?.[0]?.id ||
        providers.find((p) => p.id === choice)?.models?.[0]?.id ||
        defaultModelForProvider(choice);
      next.bedrock_mode = "iam";
      next.wire_api = "auto";
    }
    next.reasoning_effort = compatibleEffortForModel(String(next.model || ""), String(next.reasoning_effort || ""));
    next.fast_mode = false;
    const route = modelRouteForSettings(next);
    persistThreadModelRoute(route);
    setModel(route.model || "default");
    setUsage({});
  };

  const selectModel = (next: string) => {
    let resolvedModel = next;
    if (!resolvedModel) {
      if (selectedProvider === "bedrock") {
        resolvedModel =
          String(threadSettings.bedrock_mode || "iam") === "mantle"
            ? MANTLE_DEFAULT_MODEL
            : "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
      } else if (selectedProvider === "auto") {
        resolvedModel =
          preferredPick.model ||
          String(settings.model || "") ||
          defaultModelForProvider("openai");
      } else {
        resolvedModel =
          providerCatalog.find((p) => p.id === selectedProvider)?.models?.[0]?.id ||
          defaultModelForProvider(selectedProvider);
      }
    }
    const nextThreadSettings: Record<string, unknown> = {
      ...threadSettings,
      model: resolvedModel,
    };
    const inferredChoice =
      typeof inferProviderForModel === "function"
        ? inferProviderForModel(
            resolvedModel,
            typeof providerCatalog !== "undefined" ? providerCatalog : [],
            typeof threadProviderMenuValue !== "undefined" ? threadProviderMenuValue : "auto",
          )
        : null;
    if (inferredChoice && inferredChoice !== "auto") {
      if (inferredChoice.startsWith("bedrock:")) {
        const mode = inferredChoice.slice("bedrock:".length) || "iam";
        nextThreadSettings.provider = "bedrock";
        nextThreadSettings.bedrock_mode = mode;
        nextThreadSettings.wire_api =
          mode === "mantle" ? mantleWireApiForModel(resolvedModel) : "auto";
      } else {
        nextThreadSettings.provider = inferredChoice;
        nextThreadSettings.bedrock_mode = "iam";
      }
    }
    if (isMantleSettings(nextThreadSettings) && resolvedModel) {
      nextThreadSettings.wire_api = mantleWireApiForModel(resolvedModel);
    }
    nextThreadSettings.wire_api = compatibleWireApiForModel(
      resolvedModel,
      String(nextThreadSettings.provider || "auto"),
      String(nextThreadSettings.wire_api || "auto"),
    );
    nextThreadSettings.reasoning_effort = compatibleEffortForModel(
      resolvedModel,
      String(nextThreadSettings.reasoning_effort || ""),
    );
    if (
      !modelSupportsFastMode(
        resolvedModel,
        String(nextThreadSettings.provider || "auto"),
        String(nextThreadSettings.base_url || ""),
      )
    ) {
      nextThreadSettings.fast_mode = false;
    }
    if (persistThreadModelRoute(modelRouteForSettings(nextThreadSettings))) {
      setModel(resolvedModel || "default");
      return;
    }
    selectDefaultModel(resolvedModel);
  };

  const selectDefaultModel = (next: string) => {
    setModel(next || "default");
    const nextSettings: Record<string, unknown> = { ...settings, model: next, reasoning_effort: compatibleEffortForModel(next, String(settings.reasoning_effort || "")) };
    if (isMantleSettings(nextSettings) && next) {
      nextSettings.wire_api = mantleWireApiForModel(next);
    }
    nextSettings.wire_api = compatibleWireApiForModel(next,
      String(nextSettings.provider || "auto"), String(nextSettings.wire_api || "auto"));
    // Immediate save for the next turn; skip the debounced effect to avoid a double write.
    skipSettingsAutosave.current = true;
    setSettings(nextSettings);
    const patch = normalizeSettingsForSave(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    pendingSettingsPatch.current = patch;
    setVerifyMsg("Saving…");
    postSettingsSave(patch, nextSettings);
  };

  const applyBedrockMode = (mode: string) => {
    const region = String(settings.aws_region || "").trim() || "us-east-1";
    let next: Record<string, unknown>;
    if (mode === "mantle") {
      const model =
        String(settings.model || "").includes("anthropic.claude-") &&
        !String(settings.model || "").startsWith("us.")
          ? String(settings.model)
          : String(settings.model || "").startsWith("openai.gpt-oss") ||
              String(settings.model || "").startsWith("deepseek.")
            ? String(settings.model)
            : MANTLE_DEFAULT_MODEL;
      next = {
        ...settings,
        provider: "bedrock",
        bedrock_mode: "mantle",
        aws_region: region,
        base_url: `https://bedrock-mantle.${region}.api.aws/v1`,
        wire_api: mantleWireApiForModel(model),
        model,
      };
      setProviderSetupMsg(
        `Mantle (OneHUB) — ${next.base_url}. Paste Mantle API key below. Claude uses Messages; GPT-5.x uses Responses; others use chat.`,
      );
    } else if (mode === "bag") {
      next = {
        ...settings,
        provider: "bedrock",
        bedrock_mode: "bag",
        aws_region: region,
        base_url: "http://localhost:8000/api/v1",
        // Mantle often leaves wire_api=responses; BAG is chat-completions only.
        wire_api: "auto",
        model:
          String(settings.model || "") ||
          "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      };
      setProviderSetupMsg("BAG / LiteLLM gateway — save gateway key, then Test.");
    } else {
      next = {
        ...settings,
        provider: "bedrock",
        bedrock_mode: "iam",
        aws_region: region,
        base_url: "",
        // Drop Mantle Responses/chat pin — native IAM does not use wire_api.
        wire_api: "auto",
        model:
          String(settings.model || "").startsWith("openai.") ||
          String(settings.model || "").startsWith("anthropic.")
            ? "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
            : String(settings.model || "") ||
              "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      };
      setProviderSetupMsg(
        "Native IAM — uses ~/.aws credentials (no Mantle/BAG key).",
      );
    }
    skipSettingsAutosave.current = true;
    settingsRef.current = next;
    inflightSettingsKey.current = settingsSaveKey(next);
    setSettings(next);
    setModel(String(next.model || ""));
    const patch = normalizeSettingsForSave(next);
    pendingSettingsPatch.current = patch;
    setVerifyMsg("Saving…");
    postSettingsSave(patch, next);
  };

  const selectEffort = (next: string) => {
    const route = modelRouteForSettings({ ...threadSettings, reasoning_effort: next });
    if (persistThreadModelRoute(route)) return;
    selectDefaultEffort(next);
  };

  const selectFastMode = (next: boolean) => {
    if (!modelSupportsFastMode(activeModelId || model, String(threadSettings.provider || "auto"), String(threadSettings.base_url || ""))) return;
    persistThreadModelRoute(modelRouteForSettings({ ...threadSettings, fast_mode: next }));
  };

  const resetThreadModelRoute = () => {
    const route = modelRouteForSettings(settings);
    if (!persistThreadModelRoute(route)) return;
    setModel(route.model || "default");
    setUsage({});
  };

  const selectDefaultEffort = (next: string) => {
    const nextSettings = { ...settings, reasoning_effort: next };
    skipSettingsAutosave.current = true;
    setSettings(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    const patch = { reasoning_effort: next };
    pendingSettingsPatch.current = patch;
    setVerifyMsg("Saving…");
    // Effort-only patch: avoid trust prompts from an unsaved base_url draft.
    postSettingsSave(patch, nextSettings);
  };

  const selectWireApi = (next: string) => {
    const wire = compatibleWireApiForModel(String(settings.model || ""),
      String(settings.provider || "auto"), next);
    skipSettingsAutosave.current = true;
    const nextSettings = { ...settings, wire_api: wire };
    setSettings(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    const patch = { wire_api: wire };
    pendingSettingsPatch.current = patch;
    setVerifyMsg("Saving…");
    postSettingsSave(patch, nextSettings);
  };

  const selectSslVerify = (next: boolean) => {
    skipSettingsAutosave.current = true;
    const nextSettings = { ...settings, ssl_verify: next };
    setSettings(nextSettings);
    inflightSettingsKey.current = settingsSaveKey(nextSettings);
    const patch = { ssl_verify: next };
    pendingSettingsPatch.current = patch;
    setVerifyMsg("Saving…");
    postSettingsSave(patch, nextSettings);
  };

  /** OS dictation; mic picker once per session (⌥/Alt+Mic to change). */
  const toggleDictation = (forcePick = false) => {
    textareaRef.current?.focus();
    if (!dictating) {
      setItems((previous) => [
        ...previous.filter((it) => it.kind !== "status"),
        {
          kind: "status",
          text: forcePick ? "Choose a microphone…" : "Dictation…",
        },
      ]);
    }
    window.setTimeout(() => {
      post({
        type: "dictation_toggle",
        target: "composer",
        forcePick: forcePick || undefined,
      });
    }, 40);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const chord =
        (e.code === "Space" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) ||
        e.key === "F8";
      if (!chord) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        t !== textareaRef.current &&
        (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      toggleDictation();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const flushPendingSettingsSave = () => {
    // Cancel debounced autosave and push the latest patch before send so the
    // sidecar cannot pair a new model with a stale base_url / bedrock_mode.
    window.clearTimeout(settingsSaveTimer.current);
    settingsSaveTimer.current = undefined;
    const patch =
      pendingSettingsPatch.current || normalizeSettingsForSave(settings);
    const keyNow = settingsSaveKey(settings);
    if (
      patch &&
      keyNow &&
      keyNow !== committedSettingsKey.current
    ) {
      inflightSettingsKey.current = keyNow;
      pendingSettingsPatch.current = patch;
      postSettingsSave(patch, settings);
    }
  };

  const send = () => {
    if (attachmentRequestsRef.current.size > 0) {
      setItems((previous) => [
        ...previous,
        { kind: "status", text: "Finishing attachment upload…" },
      ]);
      return;
    }
    const value = draft.trim();
    if (!value) {
      return;
    }
    if (
      !ADVANCED_RESTORE_FEATURES_AVAILABLE &&
      ["/checkpoints", "/hunks", "/review", "/rewind"].includes(value)
    ) {
      clearDraft();
      setItems((previous) => [
        ...previous,
        { kind: "status", text: "Checkpoints, Review, and Rewind are temporarily unavailable." },
      ]);
      return;
    }
    // Slash commands work without a provider key; chat turns do not.
    const isSlash =
      value === "/help" ||
      value === "/compact" ||
      value === "/unlock" ||
      value === "/reset-tools" ||
      value === "/checkpoints" ||
      value === "/hunks" ||
      value === "/review" ||
      value === "/rewind";
    if (!hasApiKey && !busy && !isSlash) {
      setItems((previous) => [
        ...previous,
        {
          kind: "status",
          text: "Add a provider API key first — open Settings or run ClawAgents: Set API Key.",
        },
      ]);
      showPanel("settings");
      return;
    }
    if (value === "/help") {
      clearDraft();
      setItems((previous) => [
        ...previous,
        {
          kind: "status",
          text: "Slash commands: /unlock (reset tool lock in session) · /compact (compact context)\nKeyboard shortcuts\nPlain text: Enter — send\nRich Markdown: Enter — new paragraph\nRich Markdown: Ctrl/⌘ + Enter — send\nCtrl/⌘ + Space or F8 — dictate\nPaste or Shift-drop — attach files\nEsc — stop",
        },
      ]);
      return;
    }
    if (value === "/unlock" || value === "/reset-tools") {
      clearDraft();
      post({ type: "unlock_chat" });
      return;
    }
    if (value === "/compact") {
      clearDraft();
      setCompactPhase("start");
      post({ type: "compact_chat" });
      return;
    }
    if (value === "/checkpoints") {
      clearDraft();
      openCheckpoints();
      return;
    }
    if (value === "/hunks" || value === "/review") {
      clearDraft();
      openHunks();
      return;
    }
    if (value === "/rewind") {
      clearDraft();
      openRewind();
      return;
    }
    clearDraft();
    if (busy) {
      post({ type: "interject", text: value, chatId: chatIdRef.current });
      return;
    }
    flushPendingSettingsSave();
    // Keep send mode in sync with the Auto-approve Full access checkbox
    // (Settings allow_full_access + Act → full_access → OS sandbox off).
    const sendMode: AgentMode =
      planAct === "plan"
        ? "read_only"
        : settings.allow_full_access
          ? "full_access"
          : mode === "full_access"
            ? "auto"
            : mode;
    if (sendMode !== mode) {
      setMode(sendMode);
      post({ type: "set_mode", mode: sendMode });
    }
    // Never send a leftover Ollama/etc. id to OpenAI even if heal hasn't run yet.
    const prov = String(threadSettings.provider || "auto").trim().toLowerCase();
    let sendModel = activeModelId || undefined;
    if (
      sendModel &&
      prov &&
      prov !== "auto" &&
      prov !== "bedrock" &&
      !modelFitsProvider(sendModel, prov)
    ) {
      sendModel = defaultModelForProvider(prov);
    }
    // Empty model + OpenAI key → the preferred OpenAI model.
    if (!sendModel && hasOpenAIKey) {
      sendModel = PREFERRED_OPENAI_MODEL;
    }
    post({
      type: "send",
      text: value,
      mode: sendMode,
      includeContext,
      // Navigation updates the ref synchronously; React state can still point
      // at the previous conversation until the next render.
      chatId: chatIdRef.current,
      autoApprove,
      model: sendModel,
      modelRoute: threadModelRouteRef.current ?? undefined,
      interaction: effectiveInteraction,
      caveman,
      goal: goalMode,
    });
  };

  const beginAttachmentRequest = (requestId: string) => {
    attachmentRequestsRef.current.add(requestId);
    setAttachmentUploads(attachmentRequestsRef.current.size);
  };

  const finishAttachmentRequest = (requestId: string) => {
    if (attachmentRequestsRef.current.delete(requestId)) {
      setAttachmentUploads(attachmentRequestsRef.current.size);
    }
  };

  const renderHistoryChat = (c: ChatSummary) => {
    const title = c.title || c.id;
    const isRenaming = renamingChatId === c.id;
    const menuOpen = openChatMenuId === c.id;
    const deletePending = pendingDeleteChatId === c.id;
    const isSelected = selectedChatIds.has(c.id);
    const activity = threadActivity(
      chatAttention.has(c.id),
      unreadChatIds.has(c.id),
      Boolean(c.running),
    );
    const routeModel = c.model_route?.model?.trim();
    const groupName = c.group_id
      ? chatGroups.find((group) => group.id === c.group_id)?.name
      : undefined;
    const meta = `${c.message_count || 0} msgs${routeModel ? ` · ${routeModel}` : ""}${
      c.updated_at ? ` · ${new Date(c.updated_at * 1000).toLocaleString()}` : ""
    }${c.archived && groupName ? ` · ${groupName}` : ""}`;

    return (
      <li
        key={c.id}
        className={`${c.id === chatId ? "active" : ""}${isSelected ? " selected" : ""}`.trim()}
        draggable={!c.archived && !historySelectionMode && !isRenaming}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-claw-chat", c.id);
        }}
      >
        {isRenaming ? (
          <div className="chat-item chat-item-edit">
            <input
              className="chat-rename-input"
              value={renameDraft}
              autoFocus
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitRenameChat();
                } else if (e.key === "Escape") {
                  setRenamingChatId(undefined);
                  setRenameDraft("");
                }
              }}
              onBlur={submitRenameChat}
            />
            <div className="muted tiny">{meta}</div>
          </div>
        ) : (
          <button
            type="button"
            className="chat-item"
            aria-pressed={historySelectionMode || isSelected ? isSelected : undefined}
            title={historySelectionMode
              ? "Click to toggle selection · Shift-click selects a range"
              : "Click to open · Shift-click selects a range · Cmd/Ctrl-click toggles selection"}
            onClick={(event) => handleHistoryChatClick(event, c)}
          >
            <div className="chat-title" title={title}>
              {historySelectionMode || isSelected ? (
                <span
                  className={`chat-selected-check ${isSelected ? "selected" : ""}`.trim()}
                  aria-hidden="true"
                >
                  {isSelected ? "✓" : ""}
                </span>
              ) : null}
              {activity ? (
                <span
                  className={`chat-activity-dot ${activity}`}
                  title={threadActivityLabel(activity)}
                />
              ) : null}
              {title}
            </div>
            <div className="muted tiny">{meta}</div>
          </button>
        )}
        {!historySelectionMode ? (
          <div className="chat-row-actions">
            <button
            type="button"
            className={`ghost tiny chat-pin ${c.pinned ? "active" : ""}`}
            title={c.pinned ? "Unpin chat" : "Pin chat"}
            aria-label={c.pinned ? "Unpin chat" : "Pin chat"}
            onClick={() => {
              setOpenChatMenuId(undefined);
              post({ type: "pin_chat", chatId: c.id, pinned: !c.pinned });
            }}
          >
            {c.pinned ? "★" : "☆"}
          </button>
            <div className="chat-menu-wrap">
              <button
              type="button"
              className="ghost tiny chat-menu-trigger"
              title="Chat options"
              aria-label="Chat options"
              aria-expanded={menuOpen}
              onClick={() => {
                setPendingDeleteChatId(undefined);
                setOpenChatMenuId(menuOpen ? undefined : c.id);
              }}
            >
              ⋯
            </button>
              {menuOpen ? (
                <div className="chat-menu" role="menu">
                {deletePending ? (
                  <>
                    <button
                      type="button"
                      className="danger"
                      role="menuitem"
                      onClick={() => {
                        post({ type: "delete_chat", chatId: c.id });
                        setOpenChatMenuId(undefined);
                        setPendingDeleteChatId(undefined);
                      }}
                    >
                      Delete permanently?
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => setPendingDeleteChatId(undefined)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenChatMenuId(undefined);
                        setPendingDeleteChatId(undefined);
                        pendingForkRef.current = true;
                        beginDraftHandoff();
                        post({ type: "fork_chat", chatId: c.id });
                      }}
                    >
                      Fork
                    </button>
                    <button type="button" role="menuitem" onClick={() => beginRenameChat(c)}>
                      Rename
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        post({ type: "pin_chat", chatId: c.id, pinned: !c.pinned });
                        setOpenChatMenuId(undefined);
                      }}
                    >
                      {c.pinned ? "Unpin" : "Pin"}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        post({
                          type: "archive_chat",
                          chatId: c.id,
                          archived: !c.archived,
                        });
                        setOpenChatMenuId(undefined);
                      }}
                    >
                      {c.archived ? "Unarchive" : "Archive"}
                    </button>
                    {!c.archived ? (
                      <>
                        <div className="chat-menu-label">Move to group</div>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={!c.group_id}
                          onClick={() => {
                            moveChatsToGroup([c.id], null);
                            setOpenChatMenuId(undefined);
                          }}
                        >
                          No group
                        </button>
                        {chatGroups.map((group) => (
                          <button
                            type="button"
                            role="menuitem"
                            key={group.id}
                            disabled={c.group_id === group.id}
                            onClick={() => {
                              moveChatsToGroup([c.id], group.id);
                              setOpenChatMenuId(undefined);
                            }}
                          >
                            {group.name}
                          </button>
                        ))}
                      </>
                    ) : null}
                    <button
                      type="button"
                      className="danger"
                      role="menuitem"
                      onClick={() => setPendingDeleteChatId(c.id)}
                    >
                      Delete
                    </button>
                  </>
                )}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </li>
    );
  };

  const renderHistorySection = (
    key: HistorySectionKey,
    label: string,
    sectionChats: ChatSummary[],
    options?: { group?: ChatGroup; dropGroupId?: string | null; showEmpty?: boolean },
  ) => {
    if (!sectionChats.length && !options?.group && !options?.showEmpty) return null;
    const searching = Boolean(historyQuery.trim());
    const expanded = searching || (historySectionsExpanded[key] ?? true);
    const selectedCount = sectionChats.filter((chat) => selectedChatIds.has(chat.id)).length;
    const listId = `history-${key}-list`;
    return (
      <section
        className="chat-section"
        aria-label={`${label} chats`}
        onDragOver={(event) => {
          if (options && Array.from(event.dataTransfer.types).some((type) =>
            type === "application/x-claw-chat" || (options.group && type === "application/x-claw-group"))) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }
        }}
        onDrop={(event) => {
          if (!options) return;
          event.preventDefault();
          const chatId = event.dataTransfer.getData("application/x-claw-chat");
          if (chatId) {
            moveChatsToGroup([chatId], options.dropGroupId ?? null);
            return;
          }
          if (options.group) {
            const sourceGroupId = event.dataTransfer.getData("application/x-claw-group");
            if (sourceGroupId) reorderHistoryGroup(sourceGroupId, options.group.id);
          }
        }}
      >
        <div
          className="chat-section-heading"
          draggable={Boolean(options?.group)}
          onDragStart={(event) => {
            if (!options?.group) return;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("application/x-claw-group", options.group.id);
          }}
        >
        <button
          type="button"
          className="chat-section-toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          disabled={searching}
          title={searching
            ? "Sections stay expanded while searching"
            : `${expanded ? "Collapse" : "Expand"} ${label}`}
          onClick={() => {
            if (searching) return;
            setHistorySectionsExpanded((previous) => ({
              ...previous,
              [key]: !previous[key],
            }));
          }}
        >
          <span
            className={`chat-section-caret ${expanded ? "expanded" : ""}`.trim()}
            aria-hidden="true"
          >
            ›
          </span>
          <span className="chat-section-label">{label}</span>
          <span className="chat-section-count">{sectionChats.length}</span>
          {selectedCount > 0 ? (
            <span className="chat-section-selected">{selectedCount} selected</span>
          ) : null}
        </button>
        {options?.group ? (
          <div className="chat-menu-wrap group-menu-wrap">
            <button
              type="button"
              className="ghost tiny chat-menu-trigger"
              title={`Group options for ${label}`}
              aria-label={`Group options for ${label}`}
              aria-expanded={openGroupMenuId === options.group.id}
              onClick={() => setOpenGroupMenuId((current) =>
                current === options.group!.id ? undefined : options.group!.id)}
            >
              ⋯
            </button>
            {openGroupMenuId === options.group.id ? (
              <div className="chat-menu group-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => renameHistoryGroup(options.group!)}>
                  Rename
                </button>
                <button type="button" role="menuitem" className="danger" onClick={() => deleteHistoryGroup(options.group!)}>
                  Delete and archive chats
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        </div>
        <ul
          id={listId}
          className={`chat-list${key === "archived" ? " archived" : ""}`}
          hidden={!expanded}
        >
          {sectionChats.length ? sectionChats.map(renderHistoryChat) : (
            <li className="chat-section-empty">
              {options?.dropGroupId === null ? "Drop here to remove from a group" : "Drop conversations here"}
            </li>
          )}
        </ul>
      </section>
    );
  };

  const activeQueryPosition = queryIndex.findIndex(
    (entry) => entry.eventIndex === activeQueryEventIndex,
  );
  const pendingTurnChangedFiles = collectPendingTurnChangedFiles(items);

  return (
    <div className="app">
      <header className="header">
        <div className="header-top">
          <div className="brand" title={workspace || workspaceName}>{workspaceName}</div>
          <div className="meta">
          <ModelRouteCapsule
            disabled={!chatId}
            busy={busy}
            providerValue={threadProviderMenuValue}
            providerLabel={headerProviderLabel}
            providers={providerCatalog}
            models={allModels}
            activeModelId={activeModelId}
            effort={compatibleEffortForModel(activeModelId || model, String(threadSettings.reasoning_effort || ""))}
            showFastMode={modelSupportsFastMode(activeModelId || model, String(threadSettings.provider || "auto"), String(threadSettings.base_url || ""))}
            fastMode={threadSettings.fast_mode === true}
            showEffort={modelSupportsEffort(activeModelId || model)}
            efforts={effortOptionsForModel(activeModelId || model)}
            onProviderChange={selectThreadProvider}
            onModelChange={selectModel}
            onEffortChange={selectEffort}
            onFastModeChange={selectFastMode}
            onReset={resetThreadModelRoute}
          />
          <HeaderInfoPanel open={infoOpen} onOpenChange={setInfoOpen}
            context={ctxPct != null ? `${ctxPct}%` : "—"}
            cost={sessionCostShown > 0 ? `~${formatUsd(sessionCostShown)}` : "—"}>
            <section className="info-context-section" aria-label="Context window">
              <div className="info-section-label"><span>Context window</span><strong>{ctxPct != null ? `${ctxPct}% used` : "No usage yet"}</strong></div>
              <div className="info-context-track"><span className={ctxPct != null && ctxPct >= 80 ? "is-high" : ""} style={{ width: `${Math.min(100, Math.max(0, ctxPct ?? 0))}%` }} /></div>
              <div className="info-context-caption"><span>{contextTok > 0 ? `${contextTok.toLocaleString()} tokens` : "Awaiting first request"}</span><span>{ctx ? `${ctx.window.toLocaleString()} limit` : ""}</span></div>
              {compactPhase && <span className="compact-chip">Compacting · {compactPhase}</span>}
            </section>
            <div className="info-cost-grid">
              <div className="info-metric"><span>Current run</span><strong>{runCost != null && totalTok > 0 ? `~${formatUsd(runCost)}` : "—"}</strong></div>
              <div className="info-metric info-metric-accent"><span>Session total</span><strong>{sessionCostShown > 0 ? `~${formatUsd(sessionCostShown)}` : "—"}</strong></div>
              <div className="info-metric"><span>Requests</span><strong>{usage.requestCount ?? "—"}</strong></div>
            </div>
            <section className="info-token-section" aria-label="Token usage">
              <h3>Tokens & cache</h3>
              <dl className="info-data-rows">
                <div><dt>Run input</dt><dd>{promptTok.toLocaleString()}</dd></div>
                <div><dt>Run output</dt><dd>{completionTok.toLocaleString()}</dd></div>
                <div><dt>Next prompt</dt><dd>{usage.nextPromptEstTokens ? `~${usage.nextPromptEstTokens.toLocaleString()}` : "—"}</dd></div>
                <div><dt>Cache read</dt><dd className="info-cache-value">{cachedTok.toLocaleString()}</dd></div>
                <div><dt>Cache write</dt><dd>{cacheCreateTok.toLocaleString()}</dd></div>
                <div><dt>Cache hit rate</dt><dd className="info-cache-value">{cacheHitPct != null ? `${cacheHitPct}%` : "—"}</dd></div>
                {(usage.avgTtftMs ?? usage.ttftMs) != null ? <div><dt>Avg TTFT</dt><dd>{`${Math.round((usage.avgTtftMs ?? usage.ttftMs)!)} ms`}</dd></div> : null}
                {(usage.steadyDecodeTps ?? usage.decodeTps) != null ? <div><dt>Decode speed</dt><dd>{`${(usage.steadyDecodeTps ?? usage.decodeTps)!.toFixed(1)} tok/s`}</dd></div> : null}
                {usage.maxStepMs != null ? <div><dt>Slowest call</dt><dd>{`${(usage.maxStepMs / 1000).toFixed(1)}s`}</dd></div> : null}
                {usage.maxInputTokens ? <div><dt>Largest input</dt><dd>{usage.maxInputTokens.toLocaleString()}</dd></div> : null}
                {usage.longContextRequestCount ? <div><dt>Long-context requests</dt><dd>{usage.longContextRequestCount}</dd></div> : null}
                {efficiencyLabel(usage.efficiency) && <div><dt>Efficiency</dt><dd>{efficiencyLabel(usage.efficiency)}</dd></div>}
              </dl>
            </section>
            <ConversationTimeStats timing={conversationTiming} chatId={chatId} open={infoOpen} />
            {humanTimingEnabled && infoOpen && chatId && panel === "chat" && (
              <HumanTimeStats key={chatId} chatId={chatId} />
            )}
            <div className="info-panel-footer"><p>Estimated API costs · cache-aware</p>
          <div className="meta-actions">
            {ADVANCED_RESTORE_FEATURES_AVAILABLE && <>
              <button
              type="button"
              className={`tool-chip${checkpointsOpen ? " active" : ""}`}
              title={
                lastCheckpointLabel
                  ? `Last checkpoint ${lastCheckpointLabel} — open restore panel (/checkpoints)`
                  : "Shadow-git checkpoints (/checkpoints)"
              }
              onClick={toggleCheckpoints}
            >
              Checkpoints
              {lastCheckpointLabel ? (
                <span className="tool-chip-meta">{lastCheckpointLabel}</span>
              ) : null}
              </button>
              <button
              type="button"
              className={`tool-chip${hunksOpen ? " active" : ""}`}
              title="Attributed hunk accept/reject (/hunks)"
              onClick={toggleHunks}
            >
              Review
              {hunks.length ? (
                <span className="tool-chip-meta">{hunks.length}</span>
              ) : null}
              </button>
              <button
              type="button"
              className={`tool-chip${rewindOpen ? " active" : ""}`}
              title="Rewind workspace files to a prior prompt (/rewind)"
              onClick={toggleRewind}
            >
              Rewind
              {rewindSnaps.length ? (
                <span className="tool-chip-meta">{rewindSnaps.length}</span>
              ) : null}
              </button>
            </>}
            <button
              type="button"
              className="tool-chip compact-action"
              title={
                ctx && ctxPct != null
                  ? `Latest-request context ~${ctxPct}% (${contextTok.toLocaleString()} / ${ctx.window.toLocaleString()} configured window). ` +
                    `Includes cached input; excludes cumulative run usage and later messages. Compact session (/compact).`
                  : "Latest-request context unavailable. Compact session (/compact)"
              }
              disabled={compactPhase === "start"}
              onClick={() => {
                setCompactPhase("start");
                post({ type: "compact_chat" });
              }}
            >
              {ctx && ctxPct != null ? (
                <span className="context-meter in-chip" aria-hidden>
                  <span className="context-meter-bar">
                    <span
                      className={
                        ctx.ratio < 0.5
                          ? "context-meter-fill ok"
                          : ctx.ratio < 0.8
                            ? "context-meter-fill warn"
                            : "context-meter-fill hot"
                      }
                      style={{ width: `${Math.max(2, ctxPct)}%` }}
                    />
                  </span>
                  <span className="context-meter-pct">{ctxPct}%</span>
                </span>
              ) : null}
              Compact
            </button>
            <button
              type="button"
              className="tool-chip compact-action"
              title="Report a bug (type, speak, or screenshot → email)"
              onClick={() => {
                setBugReportOpen(true);
                setBugReportStatus("");
              }}
            >
              Report issue
            </button>
          </div>
            </div>
          </HeaderInfoPanel>
        </div>
          <div className={`pill sidecar-${sidecar}`} title={sidecarDetail || sidecar}>
            <span className="pill-dot" />
            {sidecar === "running"
              ? "Ready"
              : sidecar === "starting"
                ? "Starting"
                : sidecar === "error"
                  ? "Error"
                  : "Idle"}
          </div>
        </div>
        <nav className="tabs" aria-label="Navigation and open conversations">
          <div className="panel-tabs" role="tablist" aria-label="Panels">
            {(["chat", "history", "settings"] as Panel[]).map((p) => (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={panel === p || (p === "settings" && panel === "diagnostics")}
                className={panel === p || (p === "settings" && panel === "diagnostics") ? "tab active" : "tab"}
                onClick={() => {
                  showPanel(p);
                  if (p === "chat" && chatIdRef.current) {
                    setReadingRequest({ chatId: chatIdRef.current });
                    setOpenConversationTabs((previous) =>
                      upsertConversationTab(previous, chatIdRef.current!, chats),
                    );
                  }
                  if (p === "settings") {
                    post({ type: "load_settings" });
                    post({ type: "graphify_action", action: "status" });
                  }
                }}
              >
                {p}
              </button>
            ))}
          </div>
          {openConversationTabs.length ? (
            <div
              className="threads-popover-root"
              onMouseEnter={openThreadsPopover}
              onMouseLeave={scheduleThreadsPopoverClose}
              onFocus={openThreadsPopover}
              onBlur={(event) => {
                if (
                  !threadsPopoverPinned &&
                  !event.currentTarget.contains(event.relatedTarget as Node | null)
                ) {
                  scheduleThreadsPopoverClose();
                }
              }}
            >
              <span className="tabs-divider" aria-hidden="true">|</span>
              <button
                ref={threadsTriggerRef}
                type="button"
                className={`threads-trigger${threadsPopoverPinned ? " active" : ""}`}
                aria-haspopup="dialog"
                aria-expanded={threadsPopoverOpen}
                title="Open threads"
                onClick={() => {
                  if (threadsPopoverPinned) {
                    cancelThreadsPopoverClose();
                    setThreadsPopoverOpen(false);
                    setThreadsPopoverPinned(false);
                  } else {
                    cancelThreadsPopoverClose();
                    setThreadsPopoverOpen(true);
                    setThreadsPopoverPinned(true);
                  }
                }}
              >
                Threads
                <span className="threads-trigger-count">{openConversationTabs.length}</span>
                {openThreadsActivity ? (
                  <span
                    className={`threads-trigger-dot ${openThreadsActivity}`}
                    aria-label={threadActivityLabel(openThreadsActivity)}
                  />
                ) : null}
              </button>
              {threadsPopoverOpen ? (
                <div
                  className="threads-popover"
                  role="dialog"
                  aria-label="Open threads"
                  style={
                    threadsPopoverPosition
                      ? threadsPopoverPosition
                      : { visibility: "hidden" }
                  }
                  onMouseEnter={openThreadsPopover}
                  onMouseLeave={scheduleThreadsPopoverClose}
                >
                  <div className="threads-popover-header">
                    <strong>Open threads</strong>
                    <button
                      type="button"
                      className="threads-close-all"
                      onClick={closeAllConversationTabs}
                    >
                      Close all
                    </button>
                  </div>
                  <div className="threads-list" role="list">
                    {openThreadSections.map((section) => {
                      const expanded = threadSectionsExpanded[section.key] ?? true;
                      const sectionActivity = threadActivity(
                        section.tabs.some((tab) => chatAttention.has(tab.id)),
                        section.tabs.some((tab) => unreadChatIds.has(tab.id)),
                        section.tabs.some((tab) => Boolean(tab.running)),
                      );
                      const sectionId = `open-threads-${section.key.replace(/[^a-z0-9_-]/gi, "-")}`;
                      return (
                        <div className="threads-section" key={section.key}>
                          <button
                            type="button"
                            className="threads-section-toggle"
                            aria-expanded={expanded}
                            aria-controls={sectionId}
                            onClick={() => setThreadSectionsExpanded((previous) => ({
                              ...previous,
                              [section.key]: !expanded,
                            }))}
                          >
                            <span className={`threads-section-caret${expanded ? " expanded" : ""}`}>›</span>
                            <span className="threads-section-label">{section.label}</span>
                            <span className="threads-section-count">{section.tabs.length}</span>
                            {sectionActivity ? (
                              <span
                                className={`threads-row-status ${sectionActivity}`}
                                aria-label={threadActivityLabel(sectionActivity)}
                              />
                            ) : null}
                          </button>
                          <div id={sectionId} className="threads-section-rows" hidden={!expanded}>
                            {section.tabs.map((tab) => {
                              const active = tab.id === chatId && panel === "chat";
                              const activity = threadActivity(
                                chatAttention.has(tab.id),
                                unreadChatIds.has(tab.id),
                                Boolean(tab.running),
                              );
                              return (
                                <div
                                  className={`threads-row${active ? " active" : ""}`}
                                  key={tab.id}
                                  role="listitem"
                                >
                                  <button
                                    type="button"
                                    className="threads-row-main"
                                    title={tab.title}
                                    onClick={() => selectConversationTab(tab)}
                                  >
                                    <span
                                      className={`threads-row-status${activity ? ` ${activity}` : ""}`}
                                      aria-label={threadActivityLabel(activity)}
                                    />
                                    <span className="threads-row-title">{tab.title}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className={`threads-row-action${tab.pinned ? " pinned" : ""}`}
                                    title={tab.pinned ? `Unpin ${tab.title}` : `Pin ${tab.title}`}
                                    aria-label={tab.pinned ? `Unpin ${tab.title}` : `Pin ${tab.title}`}
                                    onClick={() => toggleConversationTabPin(tab)}
                                  >
                                    <IconPin size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="threads-row-action threads-row-close"
                                    title={`Close ${tab.title}`}
                                    aria-label={`Close ${tab.title}`}
                                    onClick={() => closeConversationTab(tab.id)}
                                  >
                                    ×
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </nav>
        {panel === "chat" && jobs.some((job) => !dismissedJobIds.has(job.job_id)) && (
          <BackgroundJobs
            jobs={jobs.filter((job) => !dismissedJobIds.has(job.job_id))}
            open={jobsOpen}
            detail={jobDetail}
            onToggle={() => {
              setJobsOpen((v) => !v);
              post({ type: "list_jobs" });
            }}
            onShow={(jobId) => post({ type: "job_output", jobId })}
            onStop={(jobId) => post({ type: "stop_job", jobId })}
            onReport={(jobId) => post({ type: "report_job", jobId })}
            onDismiss={(jobId) => {
              setDismissedJobIds((previous) => new Set(previous).add(jobId));
              if (jobDetail?.job_id === jobId) setJobDetail(null);
            }}
            onDismissFinished={() => {
              const finishedIds = jobs.filter((job) => !job.running).map((job) => job.job_id);
              setDismissedJobIds((previous) => new Set([...previous, ...finishedIds]));
              if (jobDetail && finishedIds.includes(jobDetail.job_id)) setJobDetail(null);
            }}
            onCloseDetail={() => setJobDetail(null)}
          />
        )}
        {forkNotice && panel === "chat" && (
          <div className="banner info fork-banner">
            <IconFork size={14} className="fork-banner-icon" />
            <span className="fork-banner-text">
              Switched to forked conversation: <strong>{forkNotice.title}</strong>
            </span>
            <button
              type="button"
              className="ghost tiny"
              onClick={() => setForkNotice(null)}
              title="Dismiss notification"
            >
              ✕
            </button>
          </div>
        )}
        {!hasApiKey && panel === "chat" && (
          <div className="banner warn">
            No provider credential.{" "}
            <button
              type="button"
              className="linkish"
              onClick={() => {
                showPanel("settings");
                post({ type: "load_settings" });
              }}
            >
              Open settings
            </button>
            {" or "}
            <button
              type="button"
              className="linkish"
              onClick={() => post({ type: "set_api_key" })}
            >
              Set API key
            </button>
            .
          </div>
        )}
        {sidecar === "error" && (
          <div className="banner error-banner" role="alert">
            <strong>Sidecar failed to start</strong>
            {sidecarDetail ? <> — {sidecarDetail}</> : null}
            <div className="banner-actions">
              <button
                type="button"
                className="ghost"
                onClick={() => post({ type: "select_python" })}
              >
                Select Python
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => post({ type: "install_python_deps" })}
              >
                Install Python dependencies
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => post({ type: "restart_sidecar" })}
              >
                Restart sidecar
              </button>
              If no compatible interpreter is available, select Python 3.10+ on this host.
              In an SSH window, Python must be installed on the remote host.
              Dependency installation uses the selected runtime, including its managed environment.
              Details: Output panel → <em>ClawAgents Sidecar</em>
            </div>
          </div>
        )}
      </header>

      {ADVANCED_RESTORE_FEATURES_AVAILABLE && checkpointsOpen && (
        <div className="checkpoint-panel" role="region" aria-label="Checkpoints">
          <div className="checkpoint-panel-head">
            <div>
              <strong>Checkpoints</strong>
              <span className="checkpoint-sub">Restore files, chat, or both</span>
            </div>
            <button
              type="button"
              className="tool-chip"
              onClick={closeCheckpoints}
            >
              Close
            </button>
          </div>
          {checkpoints.length === 0 ? (
            <p className="checkpoint-empty">No checkpoints yet — they appear after write tools.</p>
          ) : (
            <ul className="checkpoint-list">
              {checkpoints.slice(0, 12).map((cp) => {
                const sha = String(cp.sha || "");
                if (!sha) return null;
                const label = String(cp.tool || cp.label || cp.message || "checkpoint");
                const when = formatCheckpointWhen(checkpointTs(cp), nowTick);
                return (
                  <li key={sha}>
                    <div className="checkpoint-main">
                      <code className="checkpoint-sha">{sha.slice(0, 10)}</code>
                      <span className="checkpoint-label" title={label}>
                        {label}
                      </span>
                      {when ? <span className="checkpoint-when">{when}</span> : null}
                    </div>
                    <div className="checkpoint-actions">
                      <button
                        type="button"
                        className="tool-chip"
                        title="Restore workspace files only"
                        onClick={() => {
                          const ok = window.confirm(
                            `Restore files from checkpoint ${sha.slice(0, 10)}?\n\nWorkspace files will be overwritten to that snapshot.`,
                          );
                          if (!ok) return;
                          post({ type: "restore_checkpoint", sha, mode: "files" });
                        }}
                      >
                        Files
                      </button>
                      <button
                        type="button"
                        className="tool-chip"
                        title="Restore conversation only"
                        onClick={() => {
                          const ok = window.confirm(
                            `Restore chat from checkpoint ${sha.slice(0, 10)}?\n\nThe current conversation view will be replaced.`,
                          );
                          if (!ok) return;
                          post({
                            type: "restore_checkpoint",
                            sha,
                            mode: "conversation",
                          });
                        }}
                      >
                        Chat
                      </button>
                      <button
                        type="button"
                        className="tool-chip primary"
                        title="Restore files and conversation"
                        onClick={() => {
                          const ok = window.confirm(
                            `Restore files + chat from checkpoint ${sha.slice(0, 10)}?\n\nWorkspace files and this conversation will be overwritten.`,
                          );
                          if (!ok) return;
                          post({ type: "restore_checkpoint", sha, mode: "both" });
                        }}
                      >
                        Both
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {ADVANCED_RESTORE_FEATURES_AVAILABLE && hunksOpen && (
        <div className="checkpoint-panel" role="region" aria-label="Hunk review">
          <div className="checkpoint-panel-head">
            <div>
              <strong>Hunk review</strong>
              <span className="checkpoint-sub">Accept or reject attributed diffs</span>
            </div>
            <button
              type="button"
              className="tool-chip"
              onClick={closeHunks}
            >
              Close
            </button>
          </div>
          {hunks.length === 0 ? (
            <p className="checkpoint-empty">No pending hunks — agent edits will appear here.</p>
          ) : (
            <ul className="checkpoint-list">
              {hunks.slice(0, 40).map((h) => {
                const id = String(h.id || "");
                if (!id) return null;
                const path = String(h.path || "");
                const header = String(h.header || h.body || "").slice(0, 120);
                return (
                  <li key={id}>
                    <div className="checkpoint-main">
                      <code className="checkpoint-sha">{id.slice(0, 8)}</code>
                      <span className="checkpoint-label" title={path}>
                        {path || "file"}
                      </span>
                      {header ? (
                        <span className="checkpoint-when" title={header}>
                          {header}
                        </span>
                      ) : null}
                    </div>
                    <div className="checkpoint-actions">
                      <button
                        type="button"
                        className="tool-chip primary"
                        onClick={() => post({ type: "accept_hunk", hunkId: id })}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="tool-chip"
                        onClick={() => post({ type: "reject_hunk", hunkId: id })}
                      >
                        Reject
                      </button>
                      {path ? (
                        <button
                          type="button"
                          className="tool-chip"
                          onClick={() => post({ type: "open_file", path })}
                        >
                          Open
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {ADVANCED_RESTORE_FEATURES_AVAILABLE && rewindOpen && (
        <div className="checkpoint-panel" role="region" aria-label="Session rewind">
          <div className="checkpoint-panel-head">
            <div>
              <strong>Session rewind</strong>
              <span className="checkpoint-sub">Restore workspace files to a prior prompt</span>
            </div>
            <button type="button" className="tool-chip" onClick={closeRewind}>
              Close
            </button>
          </div>
          {rewindSnaps.length === 0 ? (
            <p className="checkpoint-empty">No rewind snapshots yet — send a prompt to create one.</p>
          ) : (
            <ul className="checkpoint-list">
              {rewindSnaps.slice().reverse().slice(0, 40).map((s) => {
                const idx = Number(s.prompt_index);
                if (!Number.isFinite(idx)) return null;
                const preview = String(s.user_text || "").slice(0, 120);
                const files = Number(s.files || 0);
                return (
                  <li key={`rw-${idx}`}>
                    <div className="checkpoint-main">
                      <code className="checkpoint-sha">#{idx}</code>
                      <span className="checkpoint-label" title={preview}>
                        {preview || "prompt"}
                      </span>
                      <span className="checkpoint-when">{files} file(s)</span>
                    </div>
                    <div className="checkpoint-actions">
                      <button
                        type="button"
                        className="tool-chip primary"
                        onClick={() => {
                          const ok = window.confirm(
                            `Rewind to prompt ${idx}?\n\nThis overwrites up to ${files || "many"} workspace files with the snapshot from that turn. Your later edits will be lost.`,
                          );
                          if (ok) post({ type: "rewind_to", promptIndex: idx });
                        }}
                      >
                        Rewind
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {panel === "history" && (
        <div className="panel">
          <div className="panel-actions history-toolbar">
            <input
              className="history-search"
              type="search"
              value={historyQuery}
              placeholder="Search titles & messages…"
              aria-label="Search chat history"
              onChange={(e) => setHistoryQuery(e.target.value)}
            />
            <button
              type="button"
              className={`ghost history-select-toggle ${historySelectionMode ? "active" : ""}`.trim()}
              aria-pressed={historySelectionMode}
              onClick={() => {
                if (historySelectionMode) clearHistorySelection();
                setHistorySelectionMode((previous) => !previous);
              }}
            >
              {historySelectionMode ? "Done" : "Select"}
            </button>
            <button type="button" className="ghost" onClick={createHistoryGroup}>
              + Group
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                clearHistorySelection();
                setHistorySelectionMode(false);
                beginDraftHandoff();
                pendingNewChatRef.current = true;
                post({ type: "new_chat" });
              }}
            >
              New
            </button>
          </div>
          {selectedChats.length > 0 ? (
            <div
              className="history-bulk-toolbar"
              role="toolbar"
              aria-label="Selected conversation actions"
            >
              <strong>{selectedChats.length} selected</strong>
              <button
                type="button"
                className="ghost tiny"
                disabled={selectedChats.length === 0}
                onClick={() => {
                  setPendingBulkDelete(false);
                  post({
                    type: "pin_chats",
                    chatIds: selectedChats.map((chat) => chat.id),
                    pinned: !allSelectedPinned,
                  });
                }}
              >
                {allSelectedPinned ? "Unpin" : "Pin"}
              </button>
              <button
                type="button"
                className="ghost tiny"
                disabled={selectedChats.length === 0}
                onClick={() => {
                  setPendingBulkDelete(false);
                  post({
                    type: "archive_chats",
                    chatIds: selectedChats.map((chat) => chat.id),
                    archived: !allSelectedArchived,
                  });
                }}
              >
                {allSelectedArchived ? "Unarchive" : "Archive"}
              </button>
              <select
                className="history-group-select"
                aria-label="Move selected conversations to group"
                defaultValue=""
                onChange={(event) => {
                  if (!event.target.value) return;
                  moveChatsToGroup(
                    selectedChats.filter((chat) => !chat.archived).map((chat) => chat.id),
                    event.target.value === "__none__" ? null : event.target.value,
                  );
                  event.target.value = "";
                }}
              >
                <option value="" disabled>Move to…</option>
                <option value="__none__">No group</option>
                {chatGroups.map((group) => (
                  <option value={group.id} key={group.id}>{group.name}</option>
                ))}
              </select>
              {pendingBulkDelete ? (
                <>
                  <button
                    type="button"
                    className="danger tiny"
                    onClick={() => {
                      post({
                        type: "delete_chats",
                        chatIds: selectedChats.map((chat) => chat.id),
                      });
                      clearHistorySelection();
                    }}
                  >
                    Delete permanently?
                  </button>
                  <button type="button" className="ghost tiny" onClick={() => setPendingBulkDelete(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="danger tiny"
                  disabled={selectedChats.length === 0}
                  onClick={() => setPendingBulkDelete(true)}
                >
                  Delete
                </button>
              )}
              <button
                type="button"
                className="ghost tiny history-selection-clear"
                disabled={selectedChats.length === 0}
                onClick={clearHistorySelection}
              >
                Clear
              </button>
            </div>
          ) : null}
          {historySearching && historyQuery.trim() ? (
            <div className="muted tiny history-hint">Searching…</div>
          ) : (
            <div className="muted tiny history-hint">
              {historySelectionMode
                ? "Click conversations to select · Shift-click selects a range"
                : "Select for batch actions · Shift-click selects a range · Cmd/Ctrl-click toggles"}
            </div>
          )}
          {historyQuery.trim() && !historySearching && chats.length >= 50 && (
            <div className="muted tiny history-hint">Showing the first 50 matches. Narrow your search to see more.</div>
          )}
          {chats.length ? (
            <div className="chat-sections">
              {renderHistorySection("pinned", "Pinned", pinnedChats)}
              {chatGroups.map((group) => renderHistorySection(
                `group:${group.id}`,
                group.name,
                groupedChats.get(group.id) || [],
                { group, dropGroupId: group.id },
              ))}
              {renderHistorySection("recent", "Recent", regularChats, { dropGroupId: null, showEmpty: true })}
              {renderHistorySection("archived", "Archived", archivedChats)}
            </div>
          ) : (
            <div className="muted">
              {historyQuery.trim() ? "No chats match that search." : "No chats yet."}
            </div>
          )}
        </div>
      )}

      {panel === "settings" && (
        <div className="panel settings">
          <div className="settings-overview">
            <nav className="settings-nav" aria-label="Settings sections">
              <a href="#settings-provider">Provider</a>
              <a href="#settings-agent">Agent</a>
              <a href="#settings-skills">Skills</a>
              <a href="#settings-tools">Tools</a>
              <a href="#settings-advanced">Advanced</a>
              <a href="#settings-troubleshooting">Troubleshooting</a>
            </nav>
            <div className="settings-save-status" role="status" aria-live="polite">
              {verifyMsg && !/^[a-z0-9_-]+:/i.test(verifyMsg)
                ? verifyMsg
                : "Changes save automatically"}
            </div>
          </div>
          <section className="settings-section" id="settings-provider">
            <h3 className="settings-heading">Provider connection</h3>
            <label>
              Provider
              <select
                value={providerMenuValue}
                onChange={(e) => {
                  const choice = e.target.value;
                  setProviderKeyDraft("");
                  setProviderSetupMsg("");
                  // Bedrock IAM / Mantle / Gateway are separate menu rows.
                  if (
                    choice === BEDROCK_SELECT_IAM ||
                    choice === BEDROCK_SELECT_MANTLE ||
                    choice === BEDROCK_SELECT_BAG
                  ) {
                    const mode =
                      choice === BEDROCK_SELECT_MANTLE
                        ? "mantle"
                        : choice === BEDROCK_SELECT_BAG
                          ? "bag"
                          : "iam";
                    applyBedrockMode(mode);
                    return;
                  }
                  // Immediate save — autosave alone left stale bedrock_mode=mantle
                  // which the host used to rewrite provider back to Bedrock.
                  const prev = settingsRef.current;
                  const leavingBedrock =
                    String(prev.provider || "") === "bedrock";
                  const prevUrl = String(prev.base_url || "");
                  const prevModel = String(prev.model || "");
                  const next: Record<string, unknown> = {
                    ...prev,
                    provider: choice,
                  };
                  if (
                    leavingBedrock ||
                    ["meta", "profile:gemma-agentic"].includes(String(prev.provider || "")) ||
                    /bedrock-mantle\./i.test(prevUrl) ||
                    /\/api\/v1\/?$/i.test(prevUrl)
                  ) {
                    next.base_url = "";
                    next.trust_custom_base_url = false;
                    next.bedrock_mode = "iam";
                    next.wire_api = "auto";
                  }
                  // Drop leftover models from another vendor (e.g. Ollama
                  // llama3.1 after switching Provider to OpenAI → 404).
                  if (
                    choice !== "auto" &&
                    prevModel &&
                    (["meta", "profile:gemma-agentic"].includes(String(prev.provider || "")) || !modelFitsProvider(prevModel, choice))
                  ) {
                    next.model = providers.find((p) => p.id === choice)?.models?.[0]?.id || defaultModelForProvider(choice);
                  }
                  if (choice === "profile:gemma-agentic") {
                    const gemma = providers.find((p) => p.id === choice);
                    next.base_url = localGemmaStatus.phase === "running" && localGemmaStatus.endpoint ? localGemmaStatus.endpoint : gemma?.base_url || GEMMA_DEFAULT_BASE_URL;
                    next.trust_custom_base_url = Boolean(prev.trust_custom_base_url && prevUrl.replace(/\/$/, "") === String(next.base_url).replace(/\/$/, ""));
                    next.model = gemma?.models?.[0]?.id || defaultModelForProvider(choice);
                    next.wire_api = "chat_completions";
                    next.reasoning_effort = "";
                    next.bedrock_mode = "iam";
                  }
                  if (choice === "meta") {
                    const meta = providers.find((p) => p.id === "meta");
                    next.base_url = meta?.base_url || META_DEFAULT_BASE_URL;
                    next.trust_custom_base_url = Boolean(
                      prev.trust_custom_base_url &&
                      prevUrl.replace(/\/$/, "") === String(next.base_url).replace(/\/$/, ""),
                    );
                    next.model = meta?.models?.[0]?.id || defaultModelForProvider("meta");
                    next.wire_api = "chat_completions";
                    next.reasoning_effort = "";
                    next.bedrock_mode = "iam";
                  }
                  skipSettingsAutosave.current = true;
                  settingsRef.current = next;
                  inflightSettingsKey.current = settingsSaveKey(next);
                  setSettings(next);
                  if (typeof next.model === "string" && next.model) {
                    setModel(next.model);
                  }
                  const patch = normalizeSettingsForSave(next);
                  pendingSettingsPatch.current = patch;
                  setVerifyMsg("Saving…");
                  postSettingsSave(patch, next);
                  if (choice === "openai") {
                    setProviderSetupMsg(
                      "OpenAI — uses OPENAI_API_KEY (api.openai.com). Base URL left empty.",
                    );
                  } else if (choice === "gemini") {
                    setProviderSetupMsg(
                      "Paste a Gemini API key below (Google AI Studio).",
                    );
                  } else if (choice === "anthropic") {
                    setProviderSetupMsg(
                      "Paste an Anthropic API key below.",
                    );
                  }
                }}
              >
                <option value="auto">auto</option>
                {providerCatalog.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.available === false ? " (no key)" : ""}
                  </option>
                ))}
              </select>
            </label>
            {(settingsProvider === "auto" || settingsProvider === "ollama") && (
              <p className="settings-hint">
                {settingsProvider === "ollama"
                  ? "Ollama usually needs no key. For a remote OpenAI-compatible host, switch Provider to OpenAI and set Base URL + key there."
                  : "Pick OpenAI, Anthropic, Gemini, or Bedrock above to save/verify that provider’s API key in one place."}
              </p>
            )}
            <label>
              {settingsProvider === "meta" ? "Base URL (required)" : "Base URL (optional — OpenAI-compatible / Ollama / BAG)"}
              <input
                value={String(settings.base_url || "")}
                onChange={(e) => setSettings((s) => ({ ...s, base_url: e.target.value }))}
                placeholder={
                  settingsProvider === "meta"
                    ? "Enter your Meta server endpoint (https://host/v1)"
                    : settingsProvider === "bedrock"
                    ? String(settings.bedrock_mode || "iam") === "mantle"
                      ? "https://bedrock-mantle.us-east-1.api.aws/v1"
                      : String(settings.bedrock_mode || "iam") === "bag"
                        ? "http://localhost:8000/api/v1"
                        : "empty = native AWS IAM"
                    : settingsProvider === "openai"
                      ? "empty = api.openai.com · or http://localhost:11434/v1"
                      : settingsProvider === "gemini"
                        ? "(unused for native Gemini — use OpenAI provider for proxies)"
                        : "http://localhost:11434/v1"
                }
                disabled={settingsProvider === "gemini"}
              />
            </label>
            {settingsProvider === "profile:gemma-agentic" && (
              <div>
                <p className="settings-hint">
                  Connect to your own endpoint, or let ClawAgents set up Gemma Q4 locally.
                  Setup downloads about 7.4 GB when missing and selects GPU or CPU automatically.
                  With Remote SSH, installation runs on the remote extension host.
                </p>
                <button type="button" disabled={["preparing", "starting", "running"].includes(localGemmaStatus.phase)}
                  onClick={() => post({ type: "setup_local_gemma" })}>
                  {localGemmaStatus.phase === "running" ? "Local Gemma is running" : "Set up / start locally"}
                </button>
                {["preparing", "starting", "running"].includes(localGemmaStatus.phase) && (
                  <button type="button" onClick={() => post({ type: "stop_local_gemma" })}>
                    {localGemmaStatus.phase === "running" ? "Stop local Gemma" : "Cancel setup"}
                  </button>
                )}
                <p className="settings-hint" role="status">{localGemmaStatus.message}</p>
              </div>
            )}
            {settingsProvider === "meta" && (
              <p className="settings-hint">
                Meta Glimmer uses Chat Completions. No API key is required by default;
                authenticated deployments use META_API_KEY. Set glimmer_30B_backend
                and glimmer_30B_model in the sidecar environment, or enter your server
                Base URL above. No server endpoint is supplied automatically.
                Approve this endpoint when prompted before starting a chat.
              </p>
            )}
            {settingsProvider === "bedrock" && (
              <div className="provider-setup">
                <h4 className="provider-setup-title">AWS Bedrock</h4>
                <div className="access-mode">
                  <span className="access-mode-label">Access mode</span>
                  <div
                    className="access-mode-seg"
                    role="radiogroup"
                    aria-label="Bedrock access mode"
                  >
                    {(
                      [
                        {
                          id: "iam",
                          title: "Native IAM",
                          sub: "Classic · AWS creds",
                        },
                        {
                          id: "mantle",
                          title: "Mantle",
                          sub: "OneHUB · API key",
                        },
                        {
                          id: "bag",
                          title: "Gateway",
                          sub: "BAG / LiteLLM",
                        },
                      ] as const
                    ).map((opt) => {
                      const active =
                        String(settings.bedrock_mode || "iam") === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={
                            active ? "access-mode-btn active" : "access-mode-btn"
                          }
                          onClick={() => applyBedrockMode(opt.id)}
                        >
                          <strong>{opt.title}</strong>
                          <span>{opt.sub}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <p className="settings-hint">
                  {String(settings.bedrock_mode || "iam") === "mantle"
                    ? "Provider → AWS Bedrock Mantle. Routes by model: Claude → Messages, GPT-5.x → Responses, others → chat. Paste Mantle API key below."
                    : String(settings.bedrock_mode || "iam") === "bag"
                      ? "Provider → AWS Bedrock Gateway. Local/remote BAG / LiteLLM — Base URL + gateway key."
                      : "Provider → AWS Bedrock (IAM). Native Converse via ~/.aws credentials, env keys, or instance role."}
                </p>
                <label>
                  AWS region
                  <input
                    value={String(settings.aws_region || "")}
                    onChange={(e) => {
                      const region = e.target.value;
                      setSettings((s) => {
                        const mode = String(s.bedrock_mode || "iam");
                        const next: Record<string, unknown> = {
                          ...s,
                          aws_region: region,
                        };
                        if (mode === "mantle" && region.trim()) {
                          next.base_url = `https://bedrock-mantle.${region.trim()}.api.aws/v1`;
                        }
                        return next;
                      });
                    }}
                    placeholder="us-east-1"
                  />
                </label>
                {String(settings.bedrock_mode || "iam") === "iam" && (
                  <label>
                    AWS profile (optional)
                    <input
                      value={String(settings.aws_profile || "")}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, aws_profile: e.target.value }))
                      }
                      placeholder="default · or named profile from ~/.aws/credentials"
                    />
                  </label>
                )}
                <div className="provider-presets">
                  {String(settings.bedrock_mode || "iam") === "mantle" && (
                    <>
                      <button
                        type="button"
                        className="ghost tiny"
                        onClick={() => {
                          const region = "us-east-1";
                          const model = MANTLE_DEFAULT_MODEL;
                          const next = {
                            ...settings,
                            provider: "bedrock",
                            bedrock_mode: "mantle",
                            aws_region: region,
                            base_url: `https://bedrock-mantle.${region}.api.aws/v1`,
                            wire_api: mantleWireApiForModel(model),
                            model,
                          };
                          setSettings(next);
                          setModel(next.model);
                          setProviderSetupMsg(
                            "Mantle us-east-1 (full catalog) — save Mantle API key.",
                          );
                        }}
                      >
                        Mantle us-east-1
                      </button>
                      <button
                        type="button"
                        className="ghost tiny"
                        onClick={() => {
                          const raw = String(settings.base_url || "").trim();
                          const region =
                            String(settings.aws_region || "").trim() || "us-east-1";
                          const normalized = normalizeMantleUrlClient(raw || region);
                          setSettings((s) => ({
                            ...s,
                            provider: "bedrock",
                            bedrock_mode: "mantle",
                            base_url: normalized,
                          }));
                          setProviderSetupMsg(`Mantle URL → ${normalized}`);
                        }}
                      >
                        Fix URL → Mantle /v1
                      </button>
                    </>
                  )}
                  {String(settings.bedrock_mode || "iam") === "bag" && (
                    <>
                      <button
                        type="button"
                        className="ghost tiny"
                        onClick={() => {
                          const next = {
                            ...settings,
                            provider: "bedrock",
                            bedrock_mode: "bag",
                            base_url: "http://localhost:8000/api/v1",
                            model:
                              String(settings.model || "") ||
                              "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
                          };
                          setSettings(next);
                          setModel(String(next.model));
                          setProviderSetupMsg("Local BAG URL applied — save key, then Test.");
                        }}
                      >
                        Local BAG (localhost:8000)
                      </button>
                      <button
                        type="button"
                        className="ghost tiny"
                        onClick={() => {
                          const raw = String(settings.base_url || "").trim();
                          if (!raw) {
                            setProviderSetupMsg(
                              "Paste CloudFormation APIBaseUrl into Base URL first.",
                            );
                            return;
                          }
                          const normalized = normalizeBagUrlClient(raw);
                          setSettings((s) => ({
                            ...s,
                            provider: "bedrock",
                            bedrock_mode: "bag",
                            base_url: normalized,
                          }));
                          setProviderSetupMsg(`Normalized to ${normalized}`);
                        }}
                      >
                        Fix URL → /api/v1
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="ghost tiny"
                    onClick={() => {
                      post({ type: "verify_key", provider: "bedrock" });
                      setProviderSetupMsg("Checking credentials…");
                    }}
                  >
                    Check credentials
                  </button>
                </div>
                <p className="settings-hint">
                  {String(settings.bedrock_mode || "iam") === "mantle"
                    ? "Mantle mode (IAM credentials not required)"
                    : String(settings.bedrock_mode || "iam") === "bag"
                      ? "BAG mode"
                      : `AWS IAM: ${hasAwsCreds ? "detected" : "not detected"}`}
                  {providerSetupMsg ? ` · ${providerSetupMsg}` : ""}
                </p>
                {String(settings.bedrock_mode || "iam") !== "iam" && (
                  <>
                    <label>
                      {String(settings.bedrock_mode) === "mantle"
                        ? "Mantle API key"
                        : "Gateway API key"}
                      <input
                        type="password"
                        autoComplete="off"
                        value={providerKeyDraft}
                        onChange={(e) => setProviderKeyDraft(e.target.value)}
                        placeholder={
                          String(settings.bedrock_mode) === "mantle"
                            ? "MANTLE_API_KEY / OneHUB key"
                            : "BAG / LiteLLM gateway key"
                        }
                      />
                    </label>
                    <div className="provider-actions">
                      <button
                        type="button"
                        className="primary tiny"
                        disabled={!providerKeyDraft.trim()}
                        onClick={() => {
                          setProviderSetupMsg(
                            String(settings.bedrock_mode) === "mantle"
                              ? "Saving Mantle key…"
                              : "Saving gateway key…",
                          );
                          post({
                            type: "set_provider_key",
                            provider: "bedrock",
                            apiKey: providerKeyDraft.trim(),
                          });
                          setProviderKeyDraft("");
                        }}
                      >
                        {String(settings.bedrock_mode) === "mantle"
                          ? "Save Mantle key"
                          : "Save gateway key"}
                      </button>
                      <button
                        type="button"
                        className="ghost tiny"
                        onClick={() => {
                          const base = String(settings.base_url || "").trim();
                          if (!base) {
                            setProviderSetupMsg("Set Base URL / Mantle mode first.");
                            return;
                          }
                          setProviderSetupMsg("Testing endpoint…");
                          post({
                            type: "test_compatible_endpoint",
                            baseUrl: base,
                            apiKey: providerKeyDraft.trim() || undefined,
                            style:
                              String(settings.bedrock_mode) === "mantle"
                                ? "openai"
                                : "bag",
                            provider: "bedrock",
                          });
                        }}
                      >
                        Test endpoint
                      </button>
                      <button
                        type="button"
                        className="ghost tiny"
                        disabled={!hasBedrockKey}
                        onClick={() => {
                          setProviderSetupMsg("Clearing key…");
                          post({ type: "clear_provider_key", provider: "bedrock" });
                        }}
                      >
                        Clear key
                      </button>
                    </div>
                    <p className="settings-hint">
                      {String(settings.bedrock_mode) === "mantle" ? "Mantle" : "Gateway"}{" "}
                      key: {hasBedrockKey ? "saved" : "not set"}
                    </p>
                  </>
                )}
              </div>
            )}
            {settingsProvider === "openai" && (
              <div className="provider-setup">
                <h4 className="provider-setup-title">OpenAI / compatible endpoint</h4>
                <p className="settings-hint">
                  Official OpenAI, or any OpenAI-compatible proxy: Ollama, vLLM, OpenRouter,
                  LiteLLM, or Bedrock Access Gateway.
                </p>
                <div className="provider-presets">
                  <button
                    type="button"
                    className={`ghost tiny${!String(settings.base_url || "").trim() ? " active" : ""}`}
                    aria-pressed={!String(settings.base_url || "").trim()}
                    onClick={() => {
                      setSettings((s) => ({
                        ...s,
                        provider: "openai",
                        base_url: "",
                        model: String(s.model || "") || PREFERRED_OPENAI_MODEL,
                      }));
                      setProviderSetupMsg("Official OpenAI (api.openai.com) — save API key below.");
                    }}
                  >
                    Official OpenAI
                  </button>
                  <button
                    type="button"
                    className={`ghost tiny${String(settings.base_url || "").includes("localhost:11434") ? " active" : ""}`}
                    aria-pressed={String(settings.base_url || "").includes("localhost:11434")}
                    onClick={() => {
                      setSettings((s) => ({
                        ...s,
                        provider: "openai",
                        base_url: "http://localhost:11434/v1",
                        model: "llama3.1",
                      }));
                      setModel("llama3.1");
                      setProviderSetupMsg("Ollama preset — key optional (use ollama).");
                    }}
                  >
                    Ollama
                  </button>
                  <button
                    type="button"
                    className={`ghost tiny${String(settings.base_url || "").includes("localhost:8000/api/v1") ? " active" : ""}`}
                    aria-pressed={String(settings.base_url || "").includes("localhost:8000/api/v1")}
                    title="Point OpenAI provider at local Bedrock Access Gateway"
                    onClick={() => {
                      setSettings((s) => ({
                        ...s,
                        provider: "openai",
                        base_url: "http://localhost:8000/api/v1",
                        model:
                          String(s.model || "") ||
                          "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
                      }));
                      setProviderSetupMsg(
                        "BAG via OpenAI-compatible client — save the gateway API key as OpenAI key.",
                      );
                    }}
                  >
                    BAG (localhost:8000)
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    onClick={() => {
                      const raw = String(settings.base_url || "").trim();
                      if (!raw) {
                        setProviderSetupMsg("Paste a host or URL into Base URL first.");
                        return;
                      }
                      const normalized = normalizeOpenAIUrlClient(raw);
                      setSettings((s) => ({ ...s, provider: "openai", base_url: normalized }));
                      setProviderSetupMsg(`Normalized to ${normalized}`);
                    }}
                  >
                    Fix URL → /v1
                  </button>
                </div>
                <label>
                  API key (OpenAI or gateway token)
                  <input
                    type="password"
                    autoComplete="off"
                    value={providerKeyDraft}
                    onChange={(e) => setProviderKeyDraft(e.target.value)}
                    placeholder="sk-… / gateway token / ollama"
                  />
                </label>
                <div className="provider-status-row">
                  <span className={`provider-status ${hasOpenAIKey ? "ok" : "muted"}`}>
                    {hasOpenAIKey ? "Key saved" : "No key saved"}
                  </span>
                  <span className="settings-hint provider-endpoint" title={
                    String(settings.base_url || "").trim() || "https://api.openai.com/v1"
                  }>
                    {String(settings.base_url || "").trim() || "Official api.openai.com"}
                  </span>
                </div>
                <div className="provider-actions">
                  <button
                    type="button"
                    className="ghost tiny"
                    disabled={!providerKeyDraft.trim()}
                    onClick={() => {
                      setProviderSetupMsg("Saving OpenAI key…");
                      post({
                        type: "set_provider_key",
                        provider: "openai",
                        apiKey: providerKeyDraft.trim(),
                      });
                      setProviderKeyDraft("");
                    }}
                  >
                    {hasOpenAIKey ? "Replace API key" : "Save API key"}
                  </button>
                  <button
                    type="button"
                    className="primary tiny"
                    onClick={() => {
                      const base = String(settings.base_url || "").trim();
                      if (!base) {
                        post({ type: "verify_key", provider: "openai" });
                        setProviderSetupMsg("Verifying official OpenAI key…");
                        return;
                      }
                      setProviderSetupMsg("Testing compatible endpoint…");
                      post({
                        type: "test_compatible_endpoint",
                        baseUrl: base,
                        apiKey: providerKeyDraft.trim() || undefined,
                        style: base.includes("/api/v1") ? "bag" : "openai",
                        provider: "openai",
                      });
                    }}
                  >
                    Test connection
                  </button>
                  <button
                    type="button"
                    className="danger tiny"
                    disabled={!hasOpenAIKey}
                    onClick={() => {
                      if (!window.confirm("Clear the saved OpenAI API key?")) return;
                      setProviderSetupMsg("Clearing OpenAI key…");
                      post({ type: "clear_provider_key", provider: "openai" });
                    }}
                  >
                    Clear key
                  </button>
                </div>
                {providerSetupMsg && (
                  <p className="settings-hint provider-feedback" role="status" aria-live="polite">
                    {providerSetupMsg}
                  </p>
                )}
              </div>
            )}
            {settingsProvider === "gemini" && (
              <div className="provider-setup">
                <h4 className="provider-setup-title">Google Gemini</h4>
                <p className="settings-hint">
                  Native Gemini API (Google AI Studio). For an OpenAI-compatible Gemini proxy,
                  switch Provider to OpenAI and set Base URL to the proxy.
                </p>
                <label>
                  Gemini API key
                  <input
                    type="password"
                    autoComplete="off"
                    value={providerKeyDraft}
                    onChange={(e) => setProviderKeyDraft(e.target.value)}
                    placeholder="AIza… from Google AI Studio"
                  />
                </label>
                <div className="provider-actions">
                  <button
                    type="button"
                    className="primary tiny"
                    disabled={!providerKeyDraft.trim()}
                    onClick={() => {
                      setProviderSetupMsg("Saving Gemini key…");
                      post({
                        type: "set_provider_key",
                        provider: "gemini",
                        apiKey: providerKeyDraft.trim(),
                      });
                      setProviderKeyDraft("");
                    }}
                  >
                    Save API key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    onClick={() => {
                      setProviderSetupMsg("Verifying Gemini key…");
                      post({ type: "verify_key", provider: "gemini" });
                    }}
                  >
                    Verify key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    disabled={!hasGeminiKey}
                    onClick={() => {
                      setProviderSetupMsg("Clearing Gemini key…");
                      post({ type: "clear_provider_key", provider: "gemini" });
                    }}
                  >
                    Clear key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    title="Use OpenAI provider + BAG for Bedrock models instead"
                    onClick={() => {
                      setSettings((s) => ({
                        ...s,
                        provider: "openai",
                        base_url: "http://localhost:8000/api/v1",
                      }));
                      setProviderSetupMsg(
                        "Switched to OpenAI + BAG — Gemini is not served by Bedrock Access Gateway.",
                      );
                    }}
                  >
                    Use BAG via OpenAI…
                  </button>
                </div>
                <p className="settings-hint">
                  Key: {hasGeminiKey ? "saved" : "not set"}
                  {providerSetupMsg ? ` · ${providerSetupMsg}` : ""}
                </p>
              </div>
            )}
            {settingsProvider === "xai" && (
              <div className="provider-setup">
                <h4 className="provider-setup-title">xAI (Grok)</h4>
                <p className="settings-hint">
                  Native xAI API at https://api.x.ai/v1 (OpenAI-compatible wire).
                  Leave Base URL empty unless you front it with a proxy.
                </p>
                <label>
                  xAI API key
                  <input
                    type="password"
                    autoComplete="off"
                    value={providerKeyDraft}
                    onChange={(e) => setProviderKeyDraft(e.target.value)}
                    placeholder="xai-\u2026 from console.x.ai"
                  />
                </label>
                <div className="provider-actions">
                  <button
                    type="button"
                    className="primary tiny"
                    disabled={!providerKeyDraft.trim()}
                    onClick={() => {
                      setProviderSetupMsg("Saving xAI key\u2026");
                      post({
                        type: "set_provider_key",
                        provider: "xai",
                        apiKey: providerKeyDraft.trim(),
                      });
                      setProviderKeyDraft("");
                    }}
                  >
                    Save API key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    onClick={() => {
                      setProviderSetupMsg("Verifying xAI key\u2026");
                      post({ type: "verify_key", provider: "xai" });
                    }}
                  >
                    Verify key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    disabled={!hasXaiKey}
                    onClick={() => {
                      setProviderSetupMsg("Clearing xAI key\u2026");
                      post({ type: "clear_provider_key", provider: "xai" });
                    }}
                  >
                    Clear key
                  </button>
                </div>
                <p className="settings-hint">
                  Key: {hasXaiKey ? "saved" : "not set"}
                  {" \u00b7 or set XAI_API_KEY in the workspace .env"}
                  {providerSetupMsg ? ` \u00b7 ${providerSetupMsg}` : ""}
                </p>
              </div>
            )}
            {settingsProvider === "anthropic" && (
              <div className="provider-setup">
                <h4 className="provider-setup-title">Anthropic</h4>
                <p className="settings-hint">
                  Native Anthropic API. For Claude on Bedrock, switch Provider to AWS Bedrock
                  (IAM) or OpenAI + BAG.
                </p>
                <label>
                  Anthropic API key
                  <input
                    type="password"
                    autoComplete="off"
                    value={providerKeyDraft}
                    onChange={(e) => setProviderKeyDraft(e.target.value)}
                    placeholder="sk-ant-…"
                  />
                </label>
                <div className="provider-actions">
                  <button
                    type="button"
                    className="primary tiny"
                    disabled={!providerKeyDraft.trim()}
                    onClick={() => {
                      setProviderSetupMsg("Saving Anthropic key…");
                      post({
                        type: "set_provider_key",
                        provider: "anthropic",
                        apiKey: providerKeyDraft.trim(),
                      });
                      setProviderKeyDraft("");
                    }}
                  >
                    Save API key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    onClick={() => {
                      setProviderSetupMsg("Verifying Anthropic key…");
                      post({ type: "verify_key", provider: "anthropic" });
                    }}
                  >
                    Verify key
                  </button>
                  <button
                    type="button"
                    className="ghost tiny"
                    disabled={!hasAnthropicKey}
                    onClick={() => {
                      setProviderSetupMsg("Clearing Anthropic key…");
                      post({ type: "clear_provider_key", provider: "anthropic" });
                    }}
                  >
                    Clear key
                  </button>
                </div>
                <p className="settings-hint">
                  Key: {hasAnthropicKey ? "saved" : "not set"}
                  {providerSetupMsg ? ` · ${providerSetupMsg}` : ""}
                </p>
              </div>
            )}
            <div className="settings-subsection">
              <div className="settings-subsection-head">
                <h4>Default model for new chats</h4>
                <span className="settings-hint">Applies to new chats in this workspace.</span>
              </div>
              <div className="settings-field-grid">
                <label>
                  Model
                  <select
                    value={String(settings.model || "")}
                    title="Only models for providers with a saved key"
                    onChange={(e) => selectDefaultModel(e.target.value)}
                  >
                    <option value="">
                      {providerModels.length ? "default" : "no key — configure provider above"}
                    </option>
                    {Boolean(String(settings.model || "").trim()) &&
                      !providerModels.some((m) => m.id === String(settings.model)) && (
                        <option value={String(settings.model)}>
                          {String(settings.model)} (unavailable)
                        </option>
                      )}
                    {providerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label || m.id}
                        {m.input_per_mtok != null
                          ? ` · $${m.input_per_mtok}/$${m.output_per_mtok} per 1M`
                          : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {modelSupportsEffort(String(settings.model || activeModelId || "")) && (
                  <label>
                    Thinking effort
                    <select
                      value={compatibleEffortForModel(String(settings.model || activeModelId || ""), String(settings.reasoning_effort || "medium"))}
                      onChange={(e) => selectDefaultEffort(e.target.value)}
                    >
                      {effortOptionsForModel(String(settings.model || "")).map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {modelSupportsEffort(String(settings.model || activeModelId || "")) && (
                <p className="settings-hint">
                  Higher effort allows deeper reasoning. It also applies to tool use when the
                  Responses API is selected or automatically chosen for GPT-5.5/5.6.
                </p>
              )}
            </div>

            {(settingsProvider === "openai" ||
              settingsProvider === "auto" ||
              settingsProvider === "ollama" ||
              settingsProvider === "bedrock") && (
              <details className="settings-compatibility">
                <summary>
                  <span className="settings-compatibility-title">
                    <span className="settings-disclosure-caret" aria-hidden="true">›</span>
                    Compatibility settings
                  </span>
                  <span className="settings-hint">Wire API and TLS</span>
                </summary>
                <div className="settings-compatibility-body">
                  <label>
                    Wire API
                    <select
                      value={String(settings.wire_api || "auto")}
                      onChange={(e) => selectWireApi(e.target.value)}
                    >
                      <option value="auto">Auto (model decides)</option>
                      <option value="responses">Responses (/v1/responses)</option>
                      <option value="chat_completions"
                        disabled={modelRequiresResponsesForTools(String(settings.model || ""), settingsProvider)}>
                        Chat Completions (/v1/chat/completions)
                      </option>
                    </select>
                    <span className="settings-hint">
                      {modelRequiresResponsesForTools(String(settings.model || ""), settingsProvider)
                        ? `${/astra/i.test(String(settings.model || "")) ? "GPT-6 Astra" : /terra/i.test(String(settings.model || "")) ? "GPT-6.1 Terra" : "GPT-6.1 Sol"} requires Responses for ClawAgents tool use. Chat Completions is supported without tools.`
                        : String(settings.bedrock_mode || "") === "mantle"
                        ? "Mantle chooses the route by model; Claude Haiku/Sonnet use Mantle Messages."
                        : "Use Responses for Codex or gateways that do not expose chat/completions."}
                    </span>
                  </label>
                  <div className="settings-toggle-field">
                    <label className="check settings-toggle-control">
                      <input
                        type="checkbox"
                        checked={settings.ssl_verify !== false}
                        onChange={(e) => selectSslVerify(e.target.checked)}
                      />
                      <span>Verify TLS certificates</span>
                    </label>
                    <p className="settings-hint">
                      Keep enabled unless your organization uses a private certificate authority.
                    </p>
                    {settings.ssl_verify === false && (
                      <p className="settings-warning" role="alert">
                        TLS certificate verification is off for this endpoint.
                      </p>
                    )}
                  </div>
                </div>
              </details>
            )}
          </section>

          <section className="settings-section" id="settings-agent">
            <h3 className="settings-heading">Agent defaults</h3>
            <label>
              Default mode
              <select
                value={String(settings.default_mode || "auto")}
                onChange={(e) => setSettings((s) => ({ ...s, default_mode: e.target.value }))}
              >
                <option value="ask">ask</option>
                <option value="read_only">read_only</option>
                <option value="auto">auto</option>
                <option value="full_access">full_access</option>
              </select>
            </label>
            <label>
              Agent persona mode
              <select
                value={String(settings.agent_mode || "")}
                onChange={(e) => setSettings((s) => ({ ...s, agent_mode: e.target.value }))}
              >
                <option value="">(none — permission mode only)</option>
                <option value="ask">ask</option>
                <option value="architect">architect</option>
                <option value="code">code</option>
                <option value="ci">ci</option>
              </select>
            </label>
            <label>
              Action mode
              <select
                value={String(settings.action_mode || "tools")}
                onChange={(e) => setSettings((s) => ({ ...s, action_mode: e.target.value }))}
              >
                <option value="tools">tools (ReAct)</option>
                <option value="code">code (CodeAct)</option>
              </select>
            </label>
            <label>
              Workspace system prompt
              <textarea
                rows={3}
                value={String(settings.workspace_system_prompt || "")}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, workspace_system_prompt: e.target.value }))
                }
              />
            </label>
          </section>

          <section className="settings-section" id="settings-skills">
            <h3 className="settings-heading">Skills</h3>
            <label className="check">
              <input type="checkbox" checked={Boolean(settings.skill_usage)}
                onChange={(e) => setSettings((s) => ({ ...s, skill_usage: e.target.checked }))} />
              Record skill usage
            </label>
            <p className="settings-hint">
              Off by default. Store successful load counts, distinct chat counts, and last-used times
              locally for this workspace. Turning this off keeps existing statistics.
              Independent of local telemetry.
            </p>
            <SkillUsageRanking data={skillUsage} enabled={Boolean(settings.skill_usage)} />
            <HarnessOptimizerPanel status={harnessOptimizeStatus} />
            <p className="settings-hint">
              Register folders that contain skills. A folder with{" "}
              <code>SKILL.md</code> registers as one skill; a parent folder registers each
              subfolder (or <code>.md</code> file) separately. Changes save automatically;
              the detected list refreshes after save.
            </p>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.skill_auto_discover ?? true)}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, skill_auto_discover: e.target.checked }))
                }
              />
              Auto-discover workspace skills/ folders
            </label>

            <div className="skill-subheading">Folders</div>
            <div className="skill-dirs">
              {(skillsPreview?.folders?.length
                ? skillsPreview.folders
                : asStringList(settings.skill_dirs).map((path) => ({
                    path,
                    origin: "registered",
                  }))
              ).map((folder) => (
                <div key={`${folder.origin}:${folder.path}`} className="skill-folder-row">
                  <div className="skill-folder-meta">
                    <span className={`skill-origin origin-${folder.origin}`}>
                      {folder.origin}
                    </span>
                    <code className="skill-folder-path" title={folder.path}>
                      {folder.path}
                    </code>
                  </div>
                  <div className="skill-row-actions">
                    {folder.origin === "auto" && (
                      <button
                        type="button"
                        className="ghost tiny"
                        title="Pin this folder so it stays if auto-discover is off"
                        onClick={() => keepSkillFolder(folder.path)}
                      >
                        Keep
                      </button>
                    )}
                    {folder.origin !== "bundled" && (
                      <button
                        type="button"
                        className="ghost tiny"
                        title={
                          folder.origin === "auto"
                            ? "Ignore this auto-discovered folder"
                            : "Remove registered folder"
                        }
                        onClick={() => removeSkillFolder(folder.path, folder.origin)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {!skillsPreview?.folders?.length && !asStringList(settings.skill_dirs).length && (
                <div className="muted tiny">No skill folders detected yet.</div>
              )}
              {asStringList(settings.skill_dirs)
                .filter((d) => d.trim() && !(skillsPreview?.folders || []).some((f) => f.path === d))
                .map((dir, idx) => (
                  <div key={`draft-${dir}-${idx}`} className="skill-dir-row">
                    <input
                      className="skill-dir-path"
                      value={dir}
                      onChange={(e) => {
                        const next = e.target.value;
                        setSettings((s) => {
                          const cur = [...asStringList(s.skill_dirs)];
                          const at = cur.indexOf(dir);
                          if (at >= 0) cur[at] = next;
                          return { ...s, skill_dirs: cur };
                        });
                      }}
                      placeholder="/path/to/skills"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="ghost skill-dir-remove"
                      title="Remove"
                      onClick={() =>
                        setSettings((s) => ({
                          ...s,
                          skill_dirs: asStringList(s.skill_dirs).filter((d) => d !== dir),
                        }))
                      }
                    >
                      ✕
                    </button>
                  </div>
                ))}
              <div className="skill-dir-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={() =>
                    setSettings((s) => ({
                      ...s,
                      skill_dirs: [...asStringList(s.skill_dirs), ""],
                    }))
                  }
                >
                  Add path
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "pick_skill_dir" })}
                >
                  Browse…
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "load_skills" })}
                >
                  Refresh list
                </button>
              </div>
            </div>

            {asStringList(settings.skill_ignore_dirs).length > 0 && (
              <>
                <div className="skill-subheading">Ignored folders</div>
                <div className="skill-dirs">
                  {asStringList(settings.skill_ignore_dirs).map((dir) => (
                    <div key={`ignored-${dir}`} className="skill-folder-row">
                      <code className="skill-folder-path muted" title={dir}>
                        {dir}
                      </code>
                      <button
                        type="button"
                        className="ghost tiny"
                        onClick={() => restoreIgnoredFolder(dir)}
                      >
                        Restore
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="skill-subheading">
              Detected skills
              {skillsPreview ? ` (${skillsPreview.skills.length})` : ""}
            </div>
            <div className="skill-list">
              {!skillsPreview && (
                <div className="muted tiny">Open Settings or click Refresh list to scan.</div>
              )}
              {skillsPreview && skillsPreview.skills.length === 0 && (
                <div className="muted tiny">No skills found in the folders above.</div>
              )}
              {(skillsPreview?.skills || []).map((skill) => {
                const excluded =
                  skill.excluded || asStringList(settings.skill_exclude).includes(skill.name);
                return (
                  <div
                    key={skill.name}
                    className={`skill-item${excluded ? " skill-item-excluded" : ""}`}
                  >
                    <div className="skill-item-main">
                      <div className="skill-item-title">
                        <strong>{skill.name}</strong>
                        {excluded && <span className="muted tiny"> · removed</span>}
                      </div>
                      {skill.description ? (
                        <div className="skill-item-desc muted tiny">{skill.description}</div>
                      ) : null}
                      {skill.when_to_use ? (
                        <div className="skill-item-desc muted tiny">
                          Use when: {skill.when_to_use}
                        </div>
                      ) : null}
                      {skill.paths && skill.paths.length > 0 ? (
                        <div className="skill-item-desc muted tiny" title={skill.paths.join(", ")}>
                          Paths: {skill.paths.slice(0, 3).join(", ")}
                          {skill.paths.length > 3 ? ` (+${skill.paths.length - 3})` : ""}
                        </div>
                      ) : null}
                      {skill.source_dir ? (
                        <code className="skill-item-src muted tiny" title={skill.path}>
                          {skill.source_dir}
                        </code>
                      ) : null}
                    </div>
                    <div className="skill-row-actions">
                      {excluded ? (
                        <button
                          type="button"
                          className="ghost tiny"
                          onClick={() => keepSkill(skill.name, skill.source_dir)}
                        >
                          Keep
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ghost tiny"
                          onClick={() => excludeSkill(skill.name)}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {Object.keys(skillsPreview?.unavailable || {}).length > 0 && (
              <>
                <div className="skill-subheading">
                  Unavailable (requirements not met)
                </div>
                <div className="skill-list">
                  {Object.entries(skillsPreview?.unavailable || {}).map(([name, reason]) => (
                    <div key={`unavail-${name}`} className="skill-item skill-item-excluded">
                      <div className="skill-item-main">
                        <div className="skill-item-title">
                          <strong>{name}</strong>
                        </div>
                        <div className="skill-item-desc muted tiny">{reason}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {Object.keys(skillsPreview?.quarantined || {}).length > 0 && (
              <>
                <div className="skill-subheading">
                  ⚠ Quarantined (failed security scan — not loaded)
                </div>
                <div className="skill-list">
                  {Object.entries(skillsPreview?.quarantined || {}).map(([name, reason]) => (
                    <div key={`quar-${name}`} className="skill-item skill-item-excluded">
                      <div className="skill-item-main">
                        <div className="skill-item-title">
                          <strong>{name}</strong>
                        </div>
                        <div className="skill-item-desc muted tiny">{reason}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {(skillsPreview?.warnings || []).length > 0 && (
              <details className="skill-warnings">
                <summary className="muted tiny">
                  Loader warnings ({(skillsPreview?.warnings || []).length})
                </summary>
                {(skillsPreview?.warnings || []).slice(0, 20).map((w, i) => (
                  <div key={`skillwarn-${i}`} className="muted tiny">
                    {w}
                  </div>
                ))}
              </details>
            )}
          </section>

          <section className="settings-section" id="settings-tools">
            <h3 className="settings-heading">Tools &amp; integrations</h3>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.mcp_enabled ?? false)}
                onChange={(e) => setSettings((s) => ({ ...s, mcp_enabled: e.target.checked }))}
              />
              Enable MCP (user ~/.clawagents/mcp.json)
            </label>
            <label
              className="check"
              title="Workspace .clawagents/mcp.json can run local commands from this repo. Off by default."
            >
              <input
                type="checkbox"
                checked={Boolean(settings.mcp_trust_workspace ?? false)}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, mcp_trust_workspace: e.target.checked }))
                }
              />
              Trust workspace MCP config
            </label>
            <label
              className="check"
              title="Required before mode=full_access is honored (otherwise demoted to auto). Also disables the OS seatbelt sandbox so gcloud/deploy can use ~/.config."
            >
              <input
                type="checkbox"
                checked={Boolean(settings.allow_full_access ?? false)}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, allow_full_access: e.target.checked }))
                }
              />
              Allow Full Access mode (also disables OS sandbox)
            </label>
            <label
              className="check"
              title="Automatically load ~/.codex/skills, ~/.claude/skills, and ~/.agents/skills so personal workflow skills (cohort, project startup, etc.) are available."
            >
              <input
                type="checkbox"
                checked={Boolean(settings.skill_user_homes ?? true)}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, skill_user_homes: e.target.checked }))
                }
              />
              Load personal skill homes (~/.codex/skills, …)
            </label>
            <label
              className="check"
              title="Load skill folders that resolve outside the workspace."
            >
              <input
                type="checkbox"
                checked={Boolean(settings.allow_external_skill_dirs ?? false)}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, allow_external_skill_dirs: e.target.checked }))
                }
              />
              Allow external skill folders
            </label>
            <label
              className="check"
              title="Sandboxed code execution + indexed search (ctx_* tools) for token-efficient bulk analysis. Requires: npm install -g context-mode"
            >
              <input
                type="checkbox"
                checked={Boolean(settings.context_mode ?? true)}
                onChange={(e) => setSettings((s) => ({ ...s, context_mode: e.target.checked }))}
              />
              Context Mode (token-efficient ctx_* tools)
            </label>
            <div className="graphify-panel" style={{ marginTop: 10, marginBottom: 8 }}>
              <div className="muted tiny" style={{ marginBottom: 6 }}>
                <strong>Graphify</strong> — local knowledge graph for architecture /
                dependency questions (query before bulk reads).
              </div>
              <label
                className="check"
                title="When on, the sidecar starts Graphify MCP against the active graph.json so the agent can call query_graph / shortest_path / god_nodes."
              >
                <input
                  type="checkbox"
                  checked={Boolean(settings.graphify ?? false)}
                  onChange={(e) => setSettings((s) => ({ ...s, graphify: e.target.checked }))}
                />
                Enable Graphify MCP (agent can query the graph)
              </label>
              <div className="muted tiny" style={{ marginTop: 6, marginBottom: 6 }}>
                {graphifyStatus
                  ? graphifyStatus.ready
                    ? `Ready — ${String(graphifyStatus.nodeCount ?? "?")} nodes` +
                      (graphifyStatus.linkCount != null
                        ? `, ${String(graphifyStatus.linkCount)} links`
                        : "") +
                      ` @ ${String(graphifyStatus.graphPath || graphifyStatus.graph_path || "")}`
                    : String(
                        graphifyStatus.hint ||
                          graphifyStatus.summary ||
                          "Not ready — build or adopt a graph.",
                      )
                  : "Status unknown — click Refresh."}
              </div>
              <div className="muted tiny" style={{ marginBottom: 6 }}>
                1. Build or choose a graph. 2. Enable MCP. 3. Ask architecture questions in chat.
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "status" })}
                >
                  Refresh status
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "ensure" })}
                  title="pip install graphifyy[mcp] into sidecar Python"
                >
                  Install package
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "extract_code" })}
                  title="AST extract — offline, writes .clawagents/graphify/graph.json"
                >
                  Build graph (code)
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "update" })}
                  title="Incremental AST update — augment after code changes"
                >
                  Augment graph
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "adopt_upstream" })}
                  title="Copy existing graphify-out/graph.json into .clawagents/graphify/"
                >
                  Adopt graphify-out
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "choose_graph" })}
                  title="Choose an existing graph.json; external graphs require a one-time trust confirmation"
                >
                  Choose graph…
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "merge_graphs" })}
                  title="Merge two or more graph.json files into a new graph without modifying the originals"
                >
                  Merge graphs…
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "extract_full" })}
                  title="Includes docs; needs LLM API keys — prefer code-only if unsure"
                >
                  Full extract (LLM)
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => post({ type: "graphify_action", action: "open_folder" })}
                >
                  Reveal folder
                </button>
              </div>
                <label>
                  Active graph source
                <select
                  value={String(settings.graphify_corpus || "workspace")}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, graphify_corpus: e.target.value }))
                  }
                >
                  <option value="workspace">Workspace (.clawagents/graphify or graphify-out)</option>
                  <option value="path">Chosen/custom graph.json path</option>
                </select>
              </label>
              {String(settings.graphify_corpus || "workspace") === "path" && (
                <label>
                  Custom graph path
                  <input
                    type="text"
                    value={
                      graphPathDraft ?? String(settings.graphify_graph_path || "")
                    }
                    onChange={(e) => setGraphPathDraft(e.target.value)}
                    onBlur={() => {
                      if (graphPathDraft === null) {
                        return;
                      }
                      const next = graphPathDraft;
                      setGraphPathDraft(null);
                      if (next !== String(settings.graphify_graph_path || "")) {
                        setSettings((s) => ({ ...s, graphify_graph_path: next }));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur();
                      } else if (e.key === "Escape") {
                        setGraphPathDraft(null);
                      }
                    }}
                    placeholder="~/.graphify/global-graph.json"
                  />
                  <span className="muted tiny">Use “Choose graph…” for a file picker and safe external-path confirmation.</span>
                </label>
              )}
            </div>
            <label
              className="check"
              title="Register Playwright browser_* tools (navigate, snapshot, click). Needs: pip install 'clawagents[browser]' && playwright install chromium. Auto-approve → Browser still decides whether each call asks first."
            >
              <input
                type="checkbox"
                checked={Boolean(settings.browser_tools)}
                onChange={(e) => setSettings((s) => ({ ...s, browser_tools: e.target.checked }))}
              />
              Enable browser tools (Playwright)
            </label>
            <div className="muted tiny" style={{ marginTop: 6 }}>
              Web search uses Tavily. Status:{" "}
              {hasTavilyKey ? (
                <strong>key configured</strong>
              ) : (
                <span>no key — save a Tavily key below</span>
              )}
              . Fetch/search auto-approve is under the composer Auto-approve → Web.
            </div>
            <label>
              Tavily API key (web_search)
              <input
                type="password"
                autoComplete="off"
                value={providerKeyDraft}
                onChange={(e) => setProviderKeyDraft(e.target.value)}
                placeholder="tvly-… from tavily.com"
              />
            </label>
            <div className="provider-actions">
              <button
                type="button"
                className="primary tiny"
                disabled={!providerKeyDraft.trim()}
                onClick={() => {
                  setProviderSetupMsg("Saving Tavily key…");
                  post({
                    type: "set_provider_key",
                    provider: "tavily",
                    apiKey: providerKeyDraft.trim(),
                  });
                  setProviderKeyDraft("");
                }}
              >
                Save Tavily key
              </button>
              <button
                type="button"
                className="ghost tiny"
                disabled={!hasTavilyKey}
                onClick={() => {
                  setProviderSetupMsg("Clearing Tavily key…");
                  post({ type: "clear_provider_key", provider: "tavily" });
                }}
              >
                Clear key
              </button>
            </div>
            {providerSetupMsg && (
              <p className="settings-hint">{providerSetupMsg}</p>
            )}
          </section>

          <section className="settings-section" id="settings-advanced">
            <h3 className="settings-heading">Advanced</h3>
            <label className="check">
              <input
                type="checkbox"
                checked={humanTimingEnabled}
                onChange={(e) => post({ type: "set_human_timing", enabled: e.target.checked })}
              />
              Estimate human time
            </label>
            <p className="settings-hint">
              Track message preparation, thread reading, and time spent viewing files linked to a conversation.
              Totals are saved in this workspace.
            </p>
            <p className="muted tiny" style={{ marginTop: 0 }}>
              Changes autosave after a short pause. API keys live under the Provider card
              above (and Tavily under Browser / web). Command Palette still has Set/Clear
              API key if you prefer dialogs.
            </p>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.telemetry)}
                onChange={(e) => setSettings((s) => ({ ...s, telemetry: e.target.checked }))}
              />
              Local telemetry (opt-in)
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.trajectory)}
                onChange={(e) => setSettings((s) => ({ ...s, trajectory: e.target.checked }))}
              />
              Trajectory logging
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.learn)}
                onChange={(e) => setSettings((s) => ({ ...s, learn: e.target.checked }))}
              />
              Learn (PTRL lessons)
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(
                  settings.context_observatory ??
                    settings.enable_context_observatory ??
                    false,
                )}
                onChange={(e) =>
                  setSettings((s) => ({
                    ...s,
                    context_observatory: e.target.checked,
                    enable_context_observatory: e.target.checked,
                  }))
                }
              />
              Context Observatory
            </label>
          </section>

          <section className="settings-section" id="settings-troubleshooting">
            <h3 className="settings-heading">Troubleshooting</h3>
            <p className="settings-hint">
              Check the local runtime, workspace, provider access, and optional integrations.
              Technical details stay hidden unless you choose to open them.
            </p>
            <div className="provider-actions">
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  showPanel("diagnostics");
                  post({ type: "load_diagnostics" });
                  post({ type: "load_stats" });
                }}
              >
                Open system diagnostics
              </button>
            </div>
          </section>

        </div>
      )}

      {panel === "diagnostics" && (
        <DiagnosticsPanel
          diagnostics={diagnostics}
          stats={stats}
          workspace={workspace}
          sidecar={sidecar}
          sidecarDetail={sidecarDetail}
          onBack={() => showPanel("settings")}
          onRefresh={() => {
            post({ type: "load_diagnostics" });
            post({ type: "load_stats" });
          }}
          onRestart={() => post({ type: "restart_sidecar" })}
        />
      )}

      {panel === "chat" && (
        <>
          <main className="messages" ref={messagesRef}>
            {items.length === 0 && (
              <div className="empty">
                <p>Multi-turn agent with providers, checkpoints, MCP, and local telemetry.</p>
                <div className="quick">
                  {["Explain the active file", "Fix workspace errors", "Summarize git status"].map(
                    (q) => (
                      <button
                        key={q}
                        type="button"
                        className="chip"
                        disabled={busy || !hasApiKey}
                        onClick={() => {
                          clearDraft();
                          // Include current auto-approve / interaction so a chip
                          // click before the persist debounce cannot use stale host state.
                          post({
                            type: "send",
                            text: q,
                            mode,
                            includeContext,
                            chatId: chatIdRef.current,
                            autoApprove,
                            model: activeModelId || undefined,
                            interaction: effectiveInteraction,
                            caveman,
                            goal: goalMode,
                          });
                        }}
                      >
                        {q}
                      </button>
                    ),
                  )}
                </div>
              </div>
            )}
            {(eventsHasMore || items.length > renderWindow) && (
              <div className="transcript-older">
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    if (eventsHasMore) {
                      post({ type: "load_older_chat", chatId, ...pageRef.current });
                    }
                    setRenderWindow((w) => w + TRANSCRIPT_RENDER_CHUNK);
                  }}
                >
                  {eventsHasMore
                    ? "Load older messages…"
                    : `Show older (${items.length - renderWindow} hidden)`}
                </button>
              </div>
            )}
            {groupTranscriptItems(
              items.slice(Math.max(0, items.length - renderWindow)),
              Math.max(0, items.length - renderWindow),
            ).map((block) => {
              if (block.kind === "tools") {
                return (
                  <ToolRunGroup
                    key={`tools-${block.index}-${block.calls[0]?.id || "run"}`}
                    calls={block.calls}
                    autoCollapse={block.autoCollapse}
                    perceivedEndAt={block.perceivedEndAt}
                    onOpenFile={(path) => post({ type: "open_file", path })}
                  />
                );
              }
              const item = block.item;
              const absoluteIndex = block.index;
              const terminalText = item.kind === "status" || item.kind === "error" ? item.text : undefined;
              const changedFiles = isTurnTerminal(item.kind, terminalText)
                ? collectTurnChangedFiles(items, absoluteIndex)
                : undefined;
              return (
                <TranscriptItem
                  key={absoluteIndex}
                  item={item}
                  changedFiles={changedFiles}
                  setItems={setItems}
                  onAskDraftChange={handleAskDraftChange}
                  onPlanFeedbackChange={handlePlanFeedbackChange}
                  onPlanFeedbackToggle={handlePlanFeedbackToggle}
                  onUserMessageMount={handleUserMessageMount}
                  onRegenerate={
                    !busy && item.kind === "assistant" && !items.slice(absoluteIndex + 1).some((next) => next.kind === "assistant")
                      ? () => post({ type: "regenerate", chatId })
                      : undefined
                  }
                  showStreamingCursor={
                    busy && streamingRef.current && absoluteIndex === items.length - 1
                  }
                />
              );
            })}
            {pendingTurnChangedFiles.length > 0 && (
              <ChangedFilesSummary files={pendingTurnChangedFiles} />
            )}
            <div ref={bottomRef} />
          </main>

          {queryIndex.length > 0 && (
            <aside
              className="query-index"
              aria-label="Your messages"
              onMouseLeave={() => setHoveredQueryPosition(undefined)}
            >
              <div className="query-index-ticks" role="list">
                {queryIndex.map((entry, position) => {
                  const hoverDistance = hoveredQueryPosition === undefined
                    ? undefined
                    : Math.abs(position - hoveredQueryPosition);
                  const hoverDistanceClass = hoverDistance !== undefined && hoverDistance <= 2
                    ? ` hover-distance-${hoverDistance}`
                    : "";
                  return (
                    <button
                      key={entry.eventIndex}
                      type="button"
                      role="listitem"
                      className={`query-index-tick${hoverDistanceClass}${entry.eventIndex === activeQueryEventIndex ? " active" : ""}`}
                      title={entry.text}
                      aria-label={`Message ${position + 1} of ${queryIndex.length}: ${entry.text}`}
                      aria-current={entry.eventIndex === activeQueryEventIndex ? "true" : undefined}
                      onMouseEnter={() => setHoveredQueryPosition(position)}
                      onFocus={() => setHoveredQueryPosition(position)}
                      onBlur={() => setHoveredQueryPosition(undefined)}
                      onClick={() => navigateToQuery(entry)}
                    >
                      <span className="query-index-mark" aria-hidden="true" />
                      <span className="query-index-preview">{entry.text}</span>
                    </button>
                  );
                })}
              </div>
              <div className="query-index-actions" role="group" aria-label="Message navigation">
                <button
                  type="button"
                  className="query-index-arrow"
                  title="Previous message"
                  aria-label="Previous message"
                  disabled={activeQueryPosition <= 0}
                  onClick={() => navigateRelativeQuery(-1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="query-index-arrow"
                  title="Next message"
                  aria-label="Next message"
                  disabled={activeQueryPosition < 0 || activeQueryPosition >= queryIndex.length - 1}
                  onClick={() => navigateRelativeQuery(1)}
                >
                  ↓
                </button>
              </div>
            </aside>
          )}

          <footer className="composer">
            <div ref={autoApproveRef} className="autoapprove">
              <button
                type="button"
                className="aa-summary has-tooltip tooltip-left"
                onClick={() => setAutoApproveOpen((o) => !o)}
                aria-expanded={autoApproveOpen}
                aria-controls="autoapprove-options"
                aria-label={`Auto-approve. ${MODE_HELP.autoApprove}`}
                data-tooltip={MODE_HELP.autoApprove}
              >
                <span className="aa-caret">{autoApproveOpen ? "▴" : "▸"}</span>
                Auto-approve:{" "}
                <strong>
                  {planAct === "plan"
                    ? "— (Plan: explore + write_plan → approve)"
                    : [
                        settings.allow_full_access && "Full access",
                        autoApprove.edit && "Edit",
                        autoApprove.execute && "Execute",
                        autoApprove.ctx && "ctx_execute",
                        autoApprove.web && "Web",
                        autoApprove.browser && "Browser",
                        settings.allow_clinical_samples && "Clinical samples",
                      ]
                        .filter(Boolean)
                        .join(", ") || "nothing (asks each time)"}
                  {caveman ? " · Caveman" : ""}
                </strong>
              </button>
              {autoApproveOpen && (
                <div id="autoapprove-options" className="aa-options">
                  <label className="check" title="Reads and searches are never gated">
                    <input type="checkbox" checked readOnly disabled />
                    Read files &amp; search <span className="muted tiny">(always)</span>
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={autoApprove.edit}
                      onChange={() => toggleApprove("edit")}
                    />
                    Edit files in workspace
                  </label>
                  <label
                    className="check"
                    title="Shell commands and other write-class tools. Read-only commands never ask."
                  >
                    <input
                      type="checkbox"
                      checked={autoApprove.execute}
                      onChange={() => toggleApprove("execute")}
                    />
                    Run commands
                  </label>
                  <label
                    className="check"
                    title="ctx_execute, ctx_execute_file, ctx_batch_execute, ctx_purge, ctx_upgrade. These run arbitrary code and can write files — ctx_execute is not a sandbox. Off = ask each time."
                  >
                    <input
                      type="checkbox"
                      checked={autoApprove.ctx}
                      onChange={() => toggleApprove("ctx")}
                    />
                    Context Mode code (ctx_execute)
                  </label>
                  <label
                    className="check"
                    title="web_fetch and web_search (Tavily). Off = ask each time. Set Tavily key under Settings → Browser / web."
                  >
                    <input
                      type="checkbox"
                      checked={autoApprove.web}
                      onChange={() => toggleApprove("web")}
                    />
                    Web fetch &amp; search
                    {!hasTavilyKey && (
                      <span className="muted tiny"> (Tavily key missing for search)</span>
                    )}
                  </label>
                  <label
                    className="check"
                    title="browser_* tools. Requires Settings → Enable browser tools. Off = ask each time."
                  >
                    <input
                      type="checkbox"
                      checked={autoApprove.browser}
                      onChange={() => toggleApprove("browser")}
                      disabled={!settings.browser_tools}
                    />
                    Browser (Playwright)
                    {!settings.browser_tools && (
                      <span className="muted tiny"> (enable in Settings first)</span>
                    )}
                  </label>
                  <label
                    className="check"
                    title="Mode=full_access + disable OS seatbelt so gcloud/deploy can use ~/.config. Also turns on Edit + Execute auto-approve."
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(settings.allow_full_access)}
                      onChange={(e) => setAllowFullAccess(e.target.checked)}
                      disabled={planAct === "plan"}
                    />
                    Full access{" "}
                    <span className="muted tiny">(no OS sandbox · gcloud/deploy)</span>
                  </label>
                  <label
                    className="check"
                    title="Default off. When on, the agent shows real clinical/tool sample rows in chat with patient ID / MRN / OR_LOG ID redacted as stable placeholders. Off = refuse direct identifiers entirely."
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(settings.allow_clinical_samples)}
                      onChange={(e) => commitSetting("allow_clinical_samples", e.target.checked)}
                    />
                    Clinical sample rows{" "}
                    <span className="muted tiny">(redact patient ID / MRN)</span>
                  </label>
                  <label
                    className="check"
                    title="Terse caveman-style replies — fewer tokens, same technical accuracy (juliusbrussee/caveman)"
                  >
                    <input
                      type="checkbox"
                      checked={caveman}
                      onChange={() => setCaveman((c) => !c)}
                    />
                    Caveman mode <span className="muted tiny">(terse replies)</span>
                  </label>
                  <div className="muted tiny">
                    <strong>Full access</strong> disables the OS sandbox (needed for gcloud
                    credentials under <code>~/.config</code>).
                    <strong> Clinical sample rows</strong> is off by default; turning it on lets
                    the agent paste real rows with patient ID / MRN / OR_LOG ID redacted.
                    <strong> Caveman</strong> makes the agent reply ultra-brief.
                    Enable browser tools under Settings; install{" "}
                    <code>clawagents[browser]</code> + Chromium for Playwright.
                  </div>
                </div>
              )}
            </div>
            <div className="toolbar">
              <div className="toolbar-modes">
                <div className="planact" role="tablist" aria-label="Goal, Plan, or Act">
                  {(["goal", "plan", "act"] as const).map((next) => (
                    <button
                      key={next}
                      type="button"
                      role="tab"
                      aria-selected={workMode === next}
                      aria-label={`${next[0].toUpperCase() + next.slice(1)}. ${MODE_HELP[next]}`}
                      className={workMode === next ? "seg active" : "seg"}
                      onClick={() => setWorkMode(next)}
                      disabled={busy}
                    >
                      {next[0].toUpperCase() + next.slice(1)}
                    </button>
                  ))}
                </div>
                <div className="planact interaction" role="tablist" aria-label="Ask or Auto">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveInteraction === "interactive"}
                    className={effectiveInteraction === "interactive" ? "seg active" : "seg"}
                    onClick={() => setInteractionStyle("interactive")}
                    disabled={busy || workMode === "plan"}
                  >
                    Ask
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveInteraction === "auto"}
                    className={effectiveInteraction === "auto" ? "seg active" : "seg"}
                    onClick={() => setInteractionStyle("auto")}
                    disabled={busy || workMode === "plan"}
                  >
                    Auto
                  </button>
                </div>
              </div>
              <div
                className="composer-menu-wrap"
                onMouseEnter={() => setContextMenuOpen(true)}
                onMouseLeave={() => { if (!contextMenuPinned) setContextMenuOpen(false); }}
              >
                <button
                  type="button"
                  className="ghost tiny"
                  onClick={() => {
                    if (contextMenuPinned) {
                      setContextMenuPinned(false);
                      setContextMenuOpen(false);
                    } else {
                      setContextMenuPinned(true);
                      setContextMenuOpen(true);
                    }
                  }}
                  aria-expanded={contextMenuOpen}
                  aria-pressed={contextMenuPinned}
                >
                  + Add context ▾
                </button>
                {contextMenuOpen && <div className="composer-menu">
                  <button type="button" onClick={() => { post({ type: "insert_context", kind: "file" }); setContextMenuPinned(false); setContextMenuOpen(false); }}>Active file</button>
                  <button type="button" onClick={() => { post({ type: "insert_context", kind: "selection" }); setContextMenuPinned(false); setContextMenuOpen(false); }}>Selection</button>
                  <button type="button" disabled={busy || attachmentUploads > 0} onClick={() => { localAttachInputRef.current?.click(); setContextMenuPinned(false); setContextMenuOpen(false); }}>Upload</button>
                  <button type="button" disabled={busy || attachmentUploads > 0} onClick={() => { post({ type: "pick_attach_files" }); setContextMenuPinned(false); setContextMenuOpen(false); }}>Workspace file</button>
                  <label className="composer-menu-check" title="Attach the active editor snippet to this request">
                    <span>Include active editor</span>
                    <input type="checkbox" checked={includeContext} onChange={(e) => setIncludeContext(e.target.checked)} />
                  </label>
                </div>}
              </div>
              <input
                ref={localAttachInputRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp,.pdf,.docx,.md,.markdown,.mdx,.txt,.text,.log,.csv,.tsv,.json,.jsonl,.ndjson,.yaml,.yml,.toml,.ini,.cfg,.conf,.xml,.html,.htm,.sql,.sh,.bash,.zsh,.py,.js,.mjs,.cjs,.ts,.tsx,.jsx,.css,.scss,.r,.rmd,.tex,.bib,.rst,text/plain,text/markdown,text/csv,application/json"
                multiple
                hidden
                onChange={(e) => {
                  const files = Array.from(e.currentTarget.files ?? []);
                  e.currentTarget.value = "";
                  void attachLocalBrowserFiles(
                    files,
                    setItems,
                    beginAttachmentRequest,
                    finishAttachmentRequest,
                  );
                }}
              />
              <div
                className="composer-menu-wrap conversation-menu-wrap"
                onMouseEnter={() => setConversationMenuOpen(true)}
                onMouseLeave={() => { if (!conversationMenuPinned) setConversationMenuOpen(false); }}
              >
                <button
                  type="button"
                  className="ghost tiny"
                  onClick={() => {
                    if (conversationMenuPinned) {
                      setConversationMenuPinned(false);
                      setConversationMenuOpen(false);
                    } else {
                      setConversationMenuPinned(true);
                      setConversationMenuOpen(true);
                    }
                  }}
                  aria-expanded={conversationMenuOpen}
                  aria-pressed={conversationMenuPinned}
                >
                  Conversation ▾
                </button>
                {conversationMenuOpen && <div className="composer-menu conversation-menu">
                  <button type="button" onClick={() => { beginDraftHandoff(); pendingNewChatRef.current = true; post({ type: "new_chat" }); setConversationMenuPinned(false); setConversationMenuOpen(false); }}>
                    <IconMessageCirclePlus size={14} /><span>New chat</span>
                  </button>
                  <button type="button" disabled={!items.length} onClick={() => { pendingForkRef.current = true; beginDraftHandoff(); post({ type: "fork_chat" }); setConversationMenuPinned(false); setConversationMenuOpen(false); }}>
                    <IconFork size={14} /><span>Fork to new chat</span>
                  </button>
                  <button type="button" disabled={!chatId || Boolean(sideChat)} onClick={() => { post({ type: "open_side_chat", chatId }); setConversationMenuPinned(false); setConversationMenuOpen(false); }}>
                    <IconComment /><span>Side Chat</span>
                  </button>
                </div>}
              </div>
            </div>
            {(pendingImages.length > 0 || pendingFiles.length > 0) && (
              <div className="image-attachments">
                {pendingImages.map((img) => (
                  <span key={img.id} className="image-chip" title={img.name}>
                    <span className="image-chip-name">🖼 {img.name}</span>
                    <button
                      type="button"
                      className="image-chip-remove"
                      title="Remove image"
                      onClick={() => post({ type: "remove_image", id: img.id })}
                    >
                      ✕
                    </button>
                  </span>
                ))}
                {pendingFiles.map((f) => (
                  <span key={f.id} className="image-chip" title={f.name}>
                    <span className="image-chip-name">📄 {f.name}</span>
                    <button
                      type="button"
                      className="image-chip-remove"
                      title="Remove file"
                      onClick={() => post({ type: "remove_file", id: f.id })}
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div
              className={`compose-row${dragOver ? " drag-over" : ""}`}
              onDragEnter={(e) => {
                e.preventDefault();
                e.stopPropagation();
                dragDepth.current += 1;
                setDragOver(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (dragDepth.current === 0) {
                  setDragOver(false);
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "copy";
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                dragDepth.current = 0;
                setDragOver(false);
                const uris = collectDropUris(e.dataTransfer);
                const localFiles = collectTransferFiles(e.dataTransfer);
                // Shift drops insert paths even when Explorer/OS only supplies
                // text/uri-list or plain paths alongside browser File objects.
                if (uris.length > 0 && (e.shiftKey || hasVsCodeUriPayload(e.dataTransfer))) {
                  post({ type: "attach_uris", uris });
                  return;
                }
                if (localFiles.length > 0) {
                  void attachLocalBrowserFiles(
                    localFiles,
                    setItems,
                    beginAttachmentRequest,
                    finishAttachmentRequest,
                  );
                  return;
                }
                if (uris.length) {
                  post({ type: "attach_uris", uris });
                } else {
                  // VS Code disables webview pointer-events during drag unless
                  // Shift is held — empty drops usually mean that restriction.
                  setItems((prev) => {
                    const next = [...prev];
                    const last = next[next.length - 1];
                    const text =
                      "Hold Shift while dropping files here (VS Code), or use +Attach.";
                    if (last?.kind === "status") {
                      next[next.length - 1] = { kind: "status", text };
                      return next;
                    }
                    return [...next, { kind: "status", text }];
                  });
                }
              }}
            >
              <div className="compose-shell">
                <div
                  className="compose-resize-handle"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    const ta = textareaRef.current;
                    if (!ta) return;
                    const startY = e.clientY;
                    const startH = ta.offsetHeight;
                    const onMove = (ev: PointerEvent) => {
                      // dragging up (negative delta) → taller
                      const delta = startY - ev.clientY;
                      const next = Math.min(Math.max(startH + delta, 52), 320);
                      ta.style.height = `${next}px`;
                    };
                    const onUp = () => {
                      document.removeEventListener("pointermove", onMove);
                      document.removeEventListener("pointerup", onUp);
                    };
                    document.addEventListener("pointermove", onMove);
                    document.addEventListener("pointerup", onUp);
                  }}
                />
                <PinnedContext
                  text={pinnedText}
                  draft={pinnedDraft}
                  allConversations={pinnedDraftAllConversations}
                  canSave={Boolean(chatId) || pinnedDraftAllConversations}
                  editing={pinnedEditing}
                  onDraft={setPinnedDraft}
                  onAllConversations={setPinnedDraftAllConversations}
                  onEdit={() => {
                    setPinnedDraft(pinnedText);
                    setPinnedDraftAllConversations(pinnedAllConversations);
                    setPinnedEditing(true);
                  }}
                  onCancel={() => {
                    setPinnedDraft(pinnedText);
                    setPinnedDraftAllConversations(pinnedAllConversations);
                    setPinnedEditing(false);
                  }}
                  onSave={() => {
                    post({
                      type: "save_pinned",
                      text: pinnedDraft.slice(0, PINNED_CONTEXT_MAX_CHARS),
                      allConversations: pinnedDraftAllConversations,
                      chatId,
                    });
                    setPinnedEditing(false);
                  }}
                />
                {composerPreviewCollapsed ? (
                  <button
                    type="button"
                    className="composer-paste-card"
                    onClick={() => {
                      setComposerPreviewCollapsed(false);
                      requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                    title="Edit pasted content"
                  >
                    <span>Pasted content · {draft.length.toLocaleString()} characters</span>
                    <span className="composer-paste-card-action">Click to edit</span>
                    <span className="composer-paste-card-preview">{draft}</span>
                  </button>
                ) : hasMarkdownFormatting(draft) ? (
                  <RichMarkdownEditor
                    key={chatId ?? "new"}
                    syncKey={chatId ?? "new"}
                    markdown={draft}
                    onChange={setDraft}
                    onEdit={(text) => recordHumanInput(text, chatIdRef.current)}
                    onExitToPlain={(text) => {
                      composerFocusTargetRef.current = "plain";
                      setDraft(text);
                    }}
                    onSend={send}
                    restoreFocus={composerFocusTargetRef.current === "rich"}
                    onFocusRestored={() => {
                      if (composerFocusTargetRef.current === "rich") {
                        composerFocusTargetRef.current = undefined;
                      }
                    }}
                    onPasteFiles={(files) => {
                      void attachLocalBrowserFiles(
                        files,
                        setItems,
                        beginAttachmentRequest,
                        finishAttachmentRequest,
                      );
                    }}
                  />
                ) : (
                  <textarea
                    ref={textareaRef}
                    value={draft}
                    onChange={(e) => {
                      const next = e.target.value;
                      recordHumanInput(next, chatIdRef.current);
                      if (hasMarkdownFormatting(next)) composerFocusTargetRef.current = "rich";
                      setDraft(next);
                    }}
                    onPaste={(e) => {
                      const files = collectTransferFiles(e.clipboardData);
                      if (files.length === 0) {
                        const plainText = e.clipboardData.getData("text/plain");
                        const pastedRichText = clipboardHtmlToMarkdown(e.clipboardData.getData("text/html"));
                        // Markdown copied from an editor may also carry HTML in
                        // which every source line is a separate div. Prefer the
                        // intact Markdown source so GFM table rows stay adjacent.
                        const pastedText = hasMarkdownFormatting(plainText)
                          ? plainText
                          : pastedRichText ?? plainText;
                        if (pastedRichText || shouldCollapsePastedText(pastedText)) {
                          // Insert it ourselves before unmounting the textarea for the
                          // collapsed card; otherwise the browser's deferred paste can
                          // be lost when React commits this state update. Structured HTML
                          // is converted as a whole so text around tables is preserved.
                          e.preventDefault();
                          const target = e.currentTarget;
                          const next =
                            target.value.slice(0, target.selectionStart) +
                            pastedText +
                            target.value.slice(target.selectionEnd);
                          recordHumanInput(next, chatIdRef.current);
                          if (hasMarkdownFormatting(next)) composerFocusTargetRef.current = "rich";
                          setDraft(next);
                          setComposerPreviewCollapsed(
                            !hasMarkdownFormatting(pastedText) && shouldCollapsePastedText(pastedText),
                          );
                        }
                        return;
                      }
                      e.preventDefault();
                      void attachLocalBrowserFiles(
                        files,
                        setItems,
                        beginAttachmentRequest,
                        finishAttachmentRequest,
                      );
                    }}
                    onDrop={(e) => {
                      // Prevent the browser's default path-insertion behavior inside textarea,
                      // but allow it to bubble up to .compose-row for custom attachment logic.
                      e.preventDefault();
                    }}
                    placeholder={`${workMode === "goal" ? "Goal" : workMode === "plan" ? "Plan" : "Act"} — ${effectiveInteraction === "auto" ? "Auto" : "Ask"}\nEnter sends · Shift + Enter adds a line\nType /help for shortcuts`}
                    rows={3}
                    onKeyDown={(e) => {
                    // Enter sends; Shift+Enter (or ⌘/Ctrl+Enter) inserts a newline.
                    // Ignore Enter while an IME composition is active.
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.metaKey &&
                      !e.ctrlKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      if (dictating) {
                        post({ type: "dictation_toggle", target: "composer" });
                      }
                      // send() owns API-key gating + slash-command exemptions
                      send();
                    } else if (e.key === "Escape" && dictating) {
                      e.preventDefault();
                      post({ type: "dictation_toggle", target: "composer" });
                    } else if (e.key === "Escape" && busy) {
                      e.preventDefault();
                      post({ type: "cancel", chatId: chatIdRef.current });
                    }
                    }}
                  />
                )}
                <div className="compose-actions">
                  <button
                    type="button"
                    className={`icon-btn mic-btn${dictating ? " active" : ""}`}
                    title={
                      dictating
                        ? "Stop dictation (Esc / Mic)"
                        : "Dictate (macOS Fn Fn · Windows Win+H). ⌃␣ / F8 · ⌥/Alt+Mic to change mic"
                    }
                    aria-label={dictating ? "Stop dictation" : "Start voice dictation"}
                    aria-pressed={dictating}
                    onClick={(e) => toggleDictation(e.altKey)}
                  >
                    {dictating ? <IconMicOff /> : <IconMic />}
                  </button>
                  {busy ? (
                    <>
                      <button
                        type="button"
                        className="icon-btn redirect-draft"
                        title="Redirect draft mid-turn (without stopping)"
                        aria-label="Redirect draft mid-turn"
                        disabled={!draft.trim()}
                        onClick={() => {
                          const value = draft.trim();
                          if (!value) return;
                          clearDraft();
                          post({ type: "interject", text: value, chatId: chatIdRef.current });
                        }}
                      >
                        <IconRedirect />
                        <span>Redirect</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn danger"
                        title="Stop generation (Esc)"
                        aria-label="Stop generation"
                        onClick={() => post({ type: "cancel", chatId: chatIdRef.current })}
                      >
                        <IconStop />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="icon-btn primary send"
                      title={
                        !hasApiKey
                          ? "Add a provider API key in Settings first"
                          : attachmentUploads > 0
                            ? "Attaching files…"
                            : "Send (Enter)"
                      }
                      aria-label={attachmentUploads > 0 ? "Attaching files" : "Send"}
                      onClick={send}
                      disabled={!draft.trim() || attachmentUploads > 0 || !hasApiKey}
                    >
                      {attachmentUploads > 0 ? <IconSpinner /> : <IconSend />}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </footer>

          {bugReportOpen ? (
            <div
              className="bug-report-overlay"
              role="dialog"
              aria-modal="true"
              aria-label="Report a bug"
            >
              <div className="bug-report-panel">
                <div className="bug-report-head">
                  <strong>Report a bug</strong>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Close"
                    aria-label="Close bug report"
                    onClick={() => {
                      if (bugReportDictating) {
                        post({ type: "dictation_toggle", target: "bug_report" });
                      }
                      setBugReportDictating(false);
                      setBugReportOpen(false);
                    }}
                  >
                    ✕
                  </button>
                </div>
                <p className="tiny muted">
                  Type, speak, or attach a screenshot. Sends via configured SMTP, or copies/opens a
                  draft when email is unavailable.
                </p>
                <textarea
                  ref={bugReportTextareaRef}
                  className="bug-report-text"
                  rows={5}
                  value={bugReportText}
                  placeholder="What went wrong?"
                  disabled={bugReportBusy}
                  onChange={(e) => setBugReportText(e.target.value)}
                />
                {bugReportShots.length > 0 ? (
                  <div className="bug-report-shots">
                    {bugReportShots.map((s, i) => (
                      <span key={`${s.name}-${i}`} className="bug-shot-chip" title={s.name}>
                        <img
                          src={`data:${s.mediaType};base64,${s.data}`}
                          alt={s.name}
                        />
                        <button
                          type="button"
                          className="image-chip-remove"
                          title="Remove"
                          onClick={() =>
                            setBugReportShots((prev) => prev.filter((_, j) => j !== i))
                          }
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="bug-report-actions">
                  <button
                    type="button"
                    className={`icon-btn mic-btn${bugReportDictating ? " active" : ""}`}
                    title="Dictate (⌥/Alt+click to change mic)"
                    aria-label="Dictate bug description"
                    aria-pressed={bugReportDictating}
                    disabled={bugReportBusy}
                    onClick={(e) => {
                      const forcePick = e.altKey;
                      bugReportTextareaRef.current?.focus();
                      if (!bugReportDictating) {
                        setBugReportStatus(
                          forcePick ? "Choose a microphone…" : "Dictation…",
                        );
                      }
                      window.setTimeout(() => {
                        post({
                          type: "dictation_toggle",
                          target: "bug_report",
                          forcePick: forcePick || undefined,
                        });
                      }, 40);
                    }}
                  >
                    {bugReportDictating ? <IconMicOff /> : <IconMic />}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Capture screenshot (macOS: drag region)"
                    aria-label="Capture screenshot"
                    disabled={bugReportBusy || bugReportShots.length >= 6}
                    onClick={() => {
                      setBugReportBusy(true);
                      setBugReportStatus("Capture a region…");
                      post({ type: "bug_report_capture_screenshot" });
                    }}
                  >
                    <IconCamera />
                  </button>
                  <button
                    type="button"
                    className="primary bug-report-send"
                    disabled={bugReportBusy || !bugReportText.trim()}
                    onClick={() => {
                      if (bugReportDictating) {
                        post({ type: "dictation_toggle", target: "bug_report" });
                      }
                      setBugReportDictating(false);
                      setBugReportBusy(true);
                      setBugReportStatus("Sending…");
                      post({
                        type: "bug_report_submit",
                        text: bugReportText.trim(),
                        screenshots: bugReportShots,
                      });
                    }}
                  >
                    {bugReportBusy ? "…" : "Send report"}
                  </button>
                </div>
                {bugReportStatus ? (
                  <div className="tiny muted">{bugReportStatus}</div>
                ) : null}
              </div>
            </div>
          ) : null}
        </>
      )}
      {sideChat ? (
        <SideChatOverlay
          sideChat={sideChat}
          hasApiKey={hasApiKey}
          setItems={(update) => replaceSideChat(sideChat.parentChatId, (current) => {
            const items = typeof update === "function" ? update(current.items) : update;
            return { ...current, items };
          })}
          onSend={(text) => {
            post({
              type: "send",
              text,
              mode: sideChat.mode,
              includeContext: false,
              chatId: sideChat.chatId,
              autoApprove,
              model: sideChat.modelRoute?.model || undefined,
              modelRoute: sideChat.modelRoute,
              interaction: effectiveInteraction,
              caveman,
              goal: goalMode,
            });
          }}
          onDraftChange={(draft) => {
            recordHumanInput(draft, sideChat.chatId);
            replaceSideChat(sideChat.parentChatId, (current) => ({ ...current, draft }));
          }}
          onMinimize={() => {
            endHumanInput();
            replaceSideChat(sideChat.parentChatId, (current) => ({ ...current, minimized: !current.minimized }));
          }}
          onPeekYChange={(peekY) => replaceSideChat(
            sideChat.parentChatId,
            (current) => ({ ...current, peekY }),
          )}
          onResize={(width, height) => replaceSideChat(
            sideChat.parentChatId,
            (current) => ({ ...current, width, height, maximized: false }),
          )}
          onToggleMaximized={() => replaceSideChat(
            sideChat.parentChatId,
            (current) => ({ ...current, maximized: !current.maximized }),
          )}
          onClose={() => {
            endHumanInput();
            post({ type: "close_side_chat", chatId: sideChat.chatId });
            replaceSideChat(sideChat.parentChatId, null);
          }}
        />
      ) : null}
    </div>
  );
}

function IconComment() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4v-4H6a2 2 0 0 1-2-2V6Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconCopy() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="9" y="3" width="12" height="14" rx="3" stroke="currentColor" strokeWidth="2" />
      <rect x="3" y="8" width="13" height="13" rx="3" fill="var(--input-bg)" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="m5 12 4.5 4.5L19 7"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Lucide's MessageCirclePlus glyph, kept inline to avoid another runtime dependency. */
function IconMessageCirclePlus({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M8 12h8M12 8v8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function IconCamera() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="13" r="3.5" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

function IconMic() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 14a3 3 0 0 0 3-3V7a3 3 0 1 0-6 0v4a3 3 0 0 0 3 3Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M19 11a7 7 0 0 1-14 0M12 18v3"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconMicOff() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 14a3 3 0 0 0 3-3V7a3 3 0 0 0-4.9-1.8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M9 9v2a3 3 0 0 0 4.2 2.7M19 11a7 7 0 0 1-9.9 6.3M5 11a7 7 0 0 0 3.1 5.8M12 18v3M4 4l16 16"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconSend() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 19V5M12 5l-6 6M12 5l6 6"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconStop() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

function IconFork({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      style={{ display: "inline-block", verticalAlign: "middle" }}
    >
      <path d="M 2 8 H 5.5 L 11 2.5 M 5.5 8 L 11 13.5" />
      <path d="M 7.5 2.5 H 11 V 6" />
      <path d="M 7.5 13.5 H 11 V 10" />
    </svg>
  );
}

function IconPin({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      style={{ display: "inline-block", verticalAlign: "middle" }}
    >
      <path d="M6 1.75h4l-.6 3.1 2.1 2.4H4.5l2.1-2.4L6 1.75Z" />
      <path d="M8 7.25v7" />
    </svg>
  );
}

function IconRedirect() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M7 7h7a5 5 0 0 1 0 10H7M7 7l3-3M7 7l3 3"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconSpinner() {
  return (
    <svg
      className="icon-spin"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" opacity="0.35" />
      <path
        d="M20 12a8 8 0 0 0-8-8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function normalizeMantleUrlClient(raw: string): string {
  const text = (raw || "").trim();
  const fallbackRegion = "us-east-1";
  if (!text || /^[a-z0-9-]+$/i.test(text)) {
    const region = text || fallbackRegion;
    return `https://bedrock-mantle.${region}.api.aws/v1`;
  }
  try {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)
      ? text
      : `https://${text}`;
    const u = new URL(withScheme);
    const host = (u.hostname || "").toLowerCase();
    if (
      host === "bedrock-mantle.api.aws" ||
      /^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/.test(host)
    ) {
      u.protocol = "https:";
      u.pathname = "/v1";
      u.search = "";
      u.hash = "";
      return u.toString().replace(/\/+$/, "");
    }
  } catch {
    /* fall through */
  }
  return `https://bedrock-mantle.${fallbackRegion}.api.aws/v1`;
}

/** Client-side mirror of extension `normalizeBagBaseUrl` for the Fix URL button. */
function normalizeBagUrlClient(raw: string): string {
  let text = (raw || "").trim().replace(/\/+$/, "");
  if (!text) {
    return "http://localhost:8000/api/v1";
  }
  text = text.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "");
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) ? text : `http://${text}`;
  try {
    const u = new URL(withScheme);
    const path = (u.pathname || "/").replace(/\/+$/, "") || "/";
    if (path === "/" || path === "") {
      u.pathname = "/api/v1";
    } else if (path === "/v1" || path === "/api") {
      u.pathname = "/api/v1";
    }
    return u.toString().replace(/\/+$/, "");
  } catch {
    return text;
  }
}

/** Client-side mirror for OpenAI-compatible …/v1 endpoints. */
function normalizeOpenAIUrlClient(raw: string): string {
  let text = (raw || "").trim().replace(/\/+$/, "");
  if (!text) {
    return "http://localhost:11434/v1";
  }
  text = text.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "");
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) ? text : `http://${text}`;
  try {
    const u = new URL(withScheme);
    const path = (u.pathname || "/").replace(/\/+$/, "") || "/";
    if (path === "/" || path === "") {
      u.pathname = "/v1";
    } else if (path === "/api") {
      u.pathname = "/v1";
    }
    // Keep /api/v1 (BAG) as-is when using OpenAI provider against BAG.
    return u.toString().replace(/\/+$/, "");
  } catch {
    return text;
  }
}

type LocalAttachmentPayload = { name: string; mediaType: string; data: string };
let localAttachmentRequestSequence = 0;

function nextLocalAttachmentRequestId(): string {
  localAttachmentRequestSequence += 1;
  return `local-${Date.now().toString(36)}-${localAttachmentRequestSequence.toString(36)}`;
}

function collectTransferFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files ?? []);
  if (files.length > 0) {
    return files;
  }
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") {
      continue;
    }
    const file = item.getAsFile();
    if (file) {
      files.push(file);
    }
  }
  return files;
}

async function attachLocalBrowserFiles(
  files: File[],
  setItems: Dispatch<SetStateAction<ChatItem[]>>,
  onRequestStarted: (requestId: string) => void,
  onRequestFinished: (requestId: string) => void,
): Promise<void> {
  if (files.length === 0) {
    return;
  }
  const limited = files.slice(0, MAX_LOCAL_ATTACHMENTS_PER_PICK);
  const errors: string[] = [];
  for (let index = 0; index < limited.length; index += 1) {
    const requestId = nextLocalAttachmentRequestId();
    onRequestStarted(requestId);
    const result = await readLocalAttachment(limited[index], index);
    if (typeof result === "string") {
      errors.push(result);
      onRequestFinished(requestId);
      continue;
    }
    try {
      // One file per message bounds Remote SSH / Codespaces IPC copies. The
      // host ACK keeps Send disabled until these bytes are actually staged.
      post({ type: "attach_local_files", requestId, files: [result] });
    } catch {
      errors.push(`${result.name} (could not be transferred)`);
      onRequestFinished(requestId);
    }
  }
  if (files.length > limited.length) {
    errors.push(`Only the first ${MAX_LOCAL_ATTACHMENTS_PER_PICK} files were considered`);
  }
  if (errors.length > 0) {
    setItems((previous) => [
      ...previous,
      { kind: "error", text: `Could not attach: ${errors.slice(0, 3).join(", ")}` },
    ]);
  }
}

async function readLocalAttachment(
  file: File,
  index: number,
): Promise<LocalAttachmentPayload | string> {
  const mediaType = localAttachmentMediaType(file);
  const fallbackName = `pasted-file-${index + 1}${extensionForMediaType(mediaType)}`;
  const name = (file.name || fallbackName).replace(/^.*[\\/]/, "").slice(0, 120);
  if (!mediaType) {
    return `${name || "file"} (use PNG, JPEG, GIF, WebP, PDF, DOCX, MD, TXT, CSV, JSON, YAML, or code/text files)`;
  }
  if (file.size === 0) {
    return `${name} (empty)`;
  }
  if (file.size > MAX_LOCAL_ATTACHMENT_BYTES) {
    return `${name} (${Math.ceil(file.size / 1024 / 1024)}MB > 10MB)`;
  }
  try {
    return { name, mediaType, data: await fileToBase64(file) };
  } catch {
    return `${name} (could not be read)`;
  }
}

const LOCAL_TEXT_EXT_MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".text": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/jsonl",
  ".ndjson": "application/x-ndjson",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".ini": "text/plain",
  ".cfg": "text/plain",
  ".conf": "text/plain",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".sql": "text/x-sql",
  ".sh": "text/x-sh",
  ".bash": "text/x-sh",
  ".zsh": "text/x-sh",
  ".py": "text/x-python",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "application/typescript",
  ".tsx": "application/typescript",
  ".jsx": "text/javascript",
  ".css": "text/css",
  ".scss": "text/css",
  ".r": "text/plain",
  ".rmd": "text/markdown",
  ".tex": "text/x-tex",
  ".bib": "text/plain",
  ".rst": "text/x-rst",
};

function localAttachmentMediaType(file: File): string {
  const lowerName = (file.name || "").toLowerCase();
  const dotIdx = lowerName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : "";
  if (ext && LOCAL_TEXT_EXT_MIME[ext]) {
    return LOCAL_TEXT_EXT_MIME[ext];
  }
  const declared = (file.type || "").toLowerCase().split(";")[0].trim();
  if (LOCAL_IMAGE_TYPES.has(declared) || LOCAL_DOCUMENT_TYPES.has(declared)) {
    return declared;
  }
  if (lowerName.endsWith(".png")) return "image/png";
  if (lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg")) return "image/jpeg";
  if (lowerName.endsWith(".gif")) return "image/gif";
  if (lowerName.endsWith(".webp")) return "image/webp";
  if (lowerName.endsWith(".pdf")) return "application/pdf";
  if (lowerName.endsWith(".docx")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  return "";
}

function extensionForMediaType(mediaType: string): string {
  if (mediaType === "image/jpeg") return ".jpg";
  if (mediaType === "image/gif") return ".gif";
  if (mediaType === "image/webp") return ".webp";
  if (mediaType === "application/pdf") return ".pdf";
  if (mediaType.includes("wordprocessingml")) return ".docx";
  if (mediaType === "text/markdown" || mediaType === "text/x-markdown") return ".md";
  if (mediaType === "text/csv") return ".csv";
  if (mediaType === "application/json") return ".json";
  if (mediaType.startsWith("text/")) return ".txt";
  return ".png";
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("File read failed"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma < 0 || !result.slice(comma + 1)) {
        reject(new Error("Invalid file data"));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}
