import type { HostToWebview } from "./protocol";

/** Base delay for short replies. Long replies wait at most three intervals. */
export const DELTA_FLUSH_INTERVAL_MS = 33;

type Timer = ReturnType<typeof setTimeout>;

export type BatcherClock = {
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
};

/**
 * Coalesces streamed `assistant_delta` messages before they reach the webview.
 *
 * Models emit a delta per token — often well over a hundred a second. Each one
 * posted to the webview is a state update that re-renders the transcript and
 * re-parses the streaming message's markdown, so a long answer cost O(n²) work
 * and visibly stuttered. Deltas for the same conversation are merged and sent
 * at most once per interval. Grow the interval as Markdown gets more expensive.
 *
 * Ordering is preserved: any other message flushes the pending deltas first,
 * so a tool card or the final message can never overtake text that preceded it.
 */
export class DeltaBatcher {
  private pending: Array<Extract<HostToWebview, { type: "assistant_delta" }>> = [];
  private timer: Timer | undefined;
  private streamChat?: string;
  private streamLength = 0;

  constructor(
    private readonly send: (msg: HostToWebview) => void,
    private readonly intervalMs = DELTA_FLUSH_INTERVAL_MS,
    private readonly clock: BatcherClock = { setTimeout, clearTimeout },
  ) {}

  post(msg: HostToWebview): void {
    if (msg.type !== "assistant_delta") {
      this.flush();
      if (msg.type === "assistant_reset" || msg.type === "assistant_message" ||
          msg.type === "user_echo" || msg.type === "tool_started" ||
          msg.type === "done" || msg.type === "error") {
        if (!msg.chatId || msg.chatId === this.streamChat) this.streamLength = 0;
      }
      this.send(msg);
      return;
    }
    if (this.streamChat !== msg.chatId) {
      this.streamChat = msg.chatId;
      this.streamLength = 0;
    }
    const priorLength = this.streamLength;
    this.streamLength += msg.delta.length;
    const last = this.pending[this.pending.length - 1];
    if (last && last.chatId === msg.chatId) {
      this.pending[this.pending.length - 1] = { ...last, delta: last.delta + msg.delta };
    } else {
      this.pending.push(msg);
    }
    if (this.timer === undefined) {
      this.timer = this.clock.setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, this.intervalMs * (priorLength >= 4096 ? 3 : priorLength >= 2048 ? 2 : 1));
    }
  }

  /** Send everything held back, in order. */
  flush(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending.length === 0) {
      return;
    }
    const batch = this.pending;
    this.pending = [];
    for (const msg of batch) {
      this.send(msg);
    }
  }

  /** Drop anything pending and stop the timer (the view is going away). */
  dispose(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = [];
    this.streamLength = 0;
    this.streamChat = undefined;
  }
}
