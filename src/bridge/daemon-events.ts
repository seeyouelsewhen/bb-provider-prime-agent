// Turns daemon session events into the translator's events. One adapter per attached session.
import type {
  PrimeEvent,
  Channel,
  RunStatus,
  TokenUsage,
  FileDiff,
  ToolImage,
  ErrorInfo,
  AutoCompact,
} from "../events.js";
import { log, type SessionEvent } from "./daemon-client.js";
import { quotaPark, quotaState } from "../state.js";
import type { AttachState, ChildSnapshot, TranscriptMessage } from "../daemon-schemas.js";
import { classifyCell, type CellDetails } from "../cell.js";
import { messageView } from "../inbox.js";
import { duration as humanDuration } from "../ui/format.js";
import { noticeViews, type CustomMessage, type NoticeView } from "../notice.js";
import { previewIpythonCode } from "../code-preview.js";

interface Part {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
}
interface AssistantMessage {
  role: string;
  content: Part[];
  provider?: string;
  model?: string;
  usage?: TokenUsage;
  stopReason?: string;
  errorMessage?: string;
  diagnostics?: { type: string; details?: Record<string, unknown> }[];
}
interface InboxMessage {
  id?: string;
  class?: string;
  text?: string;
  meta?: Record<string, unknown>;
}
interface ToolResult {
  content?: Part[];
  details?: CellDetails & { exitCode?: unknown };
}

/** The task a parent gave a subagent: its first message is an agent message, not a user message. */
export const taskText = (m: TranscriptMessage): string => {
  const text =
    m.role === "custom" && m.customType === "agent_message"
      ? userText({ ...m, role: "user" } as TranscriptMessage)
      : "";
  return text.startsWith("[task from parent]") ? text.replace(/^\[task from parent\]\s*/, "") : "";
};
export const userText = (m: TranscriptMessage): string =>
  (typeof m.content === "string"
    ? m.content
    : (m.content ?? []).map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("")
  ).trim();
const resultText = (result: unknown): string => {
  if (typeof result === "string") return result;
  return (result as ToolResult | undefined)?.content?.map((p) => p.text ?? "").join("") ?? "";
};
const toolDiffs = (result: unknown): { diffs: FileDiff[] } | {} => {
  const diffs = (result as ToolResult | undefined)?.details?.diffs;
  return diffs?.length ? { diffs } : {};
};
const toolDetails = (result: unknown): { details: CellDetails } | {} => {
  const details = (result as ToolResult | undefined)?.details;
  return details ? { details } : {};
};
const toolImages = (result: unknown): { images: ToolImage[] } | {} => {
  const images = ((result as ToolResult | undefined)?.content ?? []).flatMap((p) =>
    p.type === "image" && p.data && p.mimeType ? [{ data: p.data, mimeType: p.mimeType }] : [],
  );
  return images.length ? { images } : {};
};

/** The provider error types the daemon reports in `diagnostics[].details.providerErrorType` (Anthropic naming), and the HTTP statuses, mapped to bb's class. */
const BY_PROVIDER_TYPE: Record<string, ErrorInfo["category"]> = {
  authentication_error: "unauthorized",
  permission_error: "unauthorized",
  billing_error: "billing",
  rate_limit_error: "rate-limit",
  overloaded_error: "overloaded",
  invalid_request_error: "bad-request",
};
const BY_STATUS: Record<number, ErrorInfo["category"]> = {
  400: "bad-request",
  401: "unauthorized",
  402: "billing",
  403: "unauthorized",
  429: "rate-limit",
  529: "overloaded",
};

/**
 * bb keys its retry, billing and sign-in handling on this class (`provider.error.errorInfo`). The failed message's structured
 * diagnostic (`status`, `kind`, `providerErrorType`) decides; a retry notice carries only the daemon's formatted text
 * `... (<type>, <status>): ...`, from which the same two fields are read. Anything else is `unknown`, not a guess from prose
 * (an exception: the provider SDK's bare "Connection error.").
 */
export function classifyProviderError(message: string, details?: Record<string, unknown>): ErrorInfo {
  const formatted = /\((?:(\w+),\s*)?(\d{3})\)/.exec(message);
  const status = typeof details?.status === "number" ? details.status : formatted ? Number(formatted[2]) : null;
  const providerCode =
    typeof details?.providerErrorType === "string" ? details.providerErrorType : (formatted?.[1] ?? null);
  const category: ErrorInfo["category"] =
    details?.kind === "auth"
      ? "unauthorized"
      : (providerCode && BY_PROVIDER_TYPE[providerCode]) ||
        (status !== null && BY_STATUS[status]) ||
        (/^connection error\b/i.test(message) ? "connection-failed" : undefined) ||
        (status !== null && status >= 500 ? "internal" : undefined) ||
        "unknown";
  return { category, httpStatusCode: status, providerCode };
}

type DelegationStatus = Extract<PrimeEvent, { type: "delegation" }>["status"];

/** The child's transcript is nested under the card, so the summary is one line: progress while running, duration or error at the end. */
function childSummary(child: ChildSnapshot, status: DelegationStatus): string | undefined {
  const duration = typeof child.durationMs === "number" ? humanDuration(child.durationMs) : undefined;
  switch (status) {
    case "running":
      return [duration ? `running ${duration}` : "running", child.model, child.progressNote]
        .filter(Boolean)
        .join(" · ");
    case "completed":
      return duration ? `done \u00b7 ${duration}` : "done";
    case "interrupted":
      return duration ? `cancelled \u00b7 ${duration}` : "cancelled";
    case "failed":
      return child.error ?? undefined;
  }
}

/** The worker that applies a harness refinement is plumbing: its outcome shows as one row of its own, and it gets no card or thread. */
export const isRefineWorker = (name: string | null | undefined): boolean =>
  (name ?? "").startsWith("subagent-you-are-prime-agent-s-refine-continual-harness");

export function childEvent(child: ChildSnapshot, runHandle?: string): PrimeEvent {
  const status: DelegationStatus =
    child.status === "running"
      ? "running"
      : child.status === "error" || child.status === "failed"
        ? "failed"
        : child.status === "cancelled"
          ? "interrupted"
          : "completed";
  const summary = childSummary(child, status);
  return {
    type: "delegation",
    runHandle,
    itemId: child.id,
    childHandle: child.activeSessionId,
    label:
      child.sessionName && child.label
        ? `${child.sessionName}: ${child.label}`
        : child.label || child.sessionName || child.id,
    status,
    ...(summary ? { summary } : {}),
  };
}

/** One turn of an adopted session\u2019s history. */
export interface Segment {
  run: string;
  prompt?: string;
  compaction?: true;
  events: PrimeEvent[];
}

/** Whether a `get_state` reply says the session runs nothing and has nothing queued. */
export const stateIsIdle = (state: unknown, aborted = false): boolean => {
  const s = (state ?? {}) as { isStreaming?: boolean; sessionActions?: { active?: unknown } };
  if (s.isStreaming === true) return false;
  // After an abort the daemon suspends its queue: queued input waits for the user, only a turn already starting counts.
  return aborted ? !s.sessionActions?.active : nothingFollows(s.sessionActions);
};

/** `session_action_update.actions` when no run is active or queued: what ends a run held back at `agent_end`. */
const nothingFollows = (actions: unknown): boolean => {
  const a = (actions ?? {}) as { active?: unknown; queuedCount?: unknown; steering?: unknown[]; followUps?: unknown[] };
  return !a.active && !a.queuedCount && !a.steering?.length && !a.followUps?.length;
};

const logged = new Set<string>();
const logOnce = (message: string): void => {
  if (logged.has(message)) return;
  logged.add(message);
  log(message);
};

export class DaemonEventAdapter {
  private run?: string;
  private pendingRun?: string;
  /** The open run was started by another client (the TUI), so its prompt is not one bb sent. */
  private foreignRun = false;
  private retrying = false;
  private failure?: string;
  /** The daemon's `provider_stream_failure` diagnostic details of the failed message (status, kind, provider error type). */
  private failureDetails?: Record<string, unknown>;
  private aborted = false;
  private compacting: false | "started" | "ended" = false;
  /** The run opened for a compaction another client started. */
  private foreignCompaction = false;
  private summary = "";
  /** The kernel shells and parked cells reported to bb as background tasks, by task id, with their command. */
  private background = new Map<string, string>();
  get hasRunningShell(): boolean {
    for (const id of this.background.keys()) if (id.startsWith("shell:")) return true;
    return false;
  }
  private cellCode = new Map<string, string>();
  private parkedCells = new Map<string, string>();
  private name?: string;
  private requestedNames: string[] = [];
  constructor(private sessionId = "") {}
  /** `compaction.thresholdPercent` of the host's settings (the daemon does not report it): set it and the context meter draws the compaction line. */
  autoCompactPercent?: number;
  private bashRun?: { id: string };
  private parked = false;
  private message?: string;
  private model?: string;
  /** The model the session replied with last (or reported at attach). */
  get modelRef(): { provider: string; id: string } | undefined {
    const at = this.model?.indexOf("/") ?? -1;
    return this.model && at > 0 ? { provider: this.model.slice(0, at), id: this.model.slice(at + 1) } : undefined;
  }
  private contextWindow: number | null = null;
  private open = new Map<string, { channel: Channel; text: string }>();
  private tools = new Map<string, string>();
  private toolCalls = 0;

  get activeRun(): string | undefined {
    return this.run;
  }
  /** The running python_repl call, when there is one: bb rows made from the kernel nest under it. */
  get openCell(): string | undefined {
    for (const [callId, name] of this.tools) if (name === "python_repl") return callId;
    return undefined;
  }
  /** Finished tool calls since the run started. */
  get finishedToolCalls(): number {
    return this.toolCalls;
  }
  /** The next agent_start belongs to this prompt. */
  expectRun(handle: string): void {
    this.pendingRun = handle;
  }
  /** A finished transcript as one closed run (children that ran before the bridge attached). */
  replay(messages: TranscriptMessage[], handle: string): PrimeEvent[] {
    if (this.run || !messages.some((m) => m.role === "assistant")) return [];
    const out: PrimeEvent[] = [{ type: "run.started", runHandle: handle }];
    let n = 0;
    for (const m of messages) this.replayMessage(m, messages, handle, () => `h${n++}`, out);
    out.push({ type: "run.completed", runHandle: handle, status: "completed" });
    return out;
  }
  /** An adopted session's transcript cut at its user prompts and compactions: each segment is a turn, with the prompt that started it. */
  segments(messages: TranscriptMessage[], handle: string): Segment[] {
    const segments: Segment[] = [];
    let n = 0;
    let turn: Segment | undefined;
    for (const m of messages) {
      if (m.role === "compactionSummary") {
        const run = `${handle}/s${segments.length}`;
        segments.push({
          run,
          events: [
            { type: "compaction.started", runHandle: run },
            {
              type: "compaction.ended",
              runHandle: run,
              aborted: false,
              ...(typeof m.summary === "string" ? { summary: m.summary } : {}),
              ...(typeof m.tokensBefore === "number" ? { tokensBefore: m.tokensBefore } : {}),
            },
          ],
          compaction: true,
        });
        turn = undefined;
      } else if (m.role === "user" || (this.speaker !== "You" && taskText(m))) {
        const text = m.role === "user" ? userText(m) : taskText(m);
        if (!text) continue;
        turn = { run: `${handle}/s${segments.length}`, prompt: text, events: [] };
        segments.push(turn);
      } else if (m.role === "assistant" || m.role === "custom") {
        if (!turn) {
          turn = { run: `${handle}/s${segments.length}`, events: [] };
          segments.push(turn);
        }
        this.replayMessage(m, messages, turn.run, () => `h${n++}`, turn.events);
      }
    }
    return segments;
  }
  /** The segments as turns without a provider turn id, a prompt shown as a quote: for when bb cannot be asked to show it as the user's message. */
  quoted(segments: Segment[]): PrimeEvent[] {
    const out: PrimeEvent[] = [];
    for (const [i, seg] of segments.entries()) {
      const bare = (run: string, events: PrimeEvent[]) =>
        out.push({ type: "run.started", runHandle: run, bare: true }, ...events, {
          type: "run.completed",
          runHandle: run,
          status: "completed",
        });
      if (seg.prompt !== undefined) bare(`${seg.run}/q`, this.promptMessage(`${seg.run}/q`, seg.prompt, `q${i}`));
      if (seg.compaction || seg.events.length) bare(seg.run, seg.events);
    }
    return out;
  }
  private replayMessage(
    m: TranscriptMessage,
    messages: TranscriptMessage[],
    run: string,
    id: () => string,
    out: PrimeEvent[],
  ): void {
    if (m.role === "custom") {
      for (const view of noticeViews(m as CustomMessage)) out.push(...this.notice(view, id(), run));
      return;
    }
    if (m.role !== "assistant") return;
    for (const part of Array.isArray(m.content) ? m.content : []) {
      if (part.type === "text" || part.type === "thinking") {
        const text = (part.type === "text" ? part.text : part.thinking) ?? "";
        if (!text) continue;
        const itemId = id();
        out.push(
          { type: "message.open", runHandle: run, itemId, channel: part.type },
          { type: "message.close", runHandle: run, itemId, channel: part.type, text },
        );
      } else if (part.type === "toolCall" && part.id) {
        const result = messages.find((r) => r.role === "toolResult" && r.toolCallId === part.id);
        if (this.skipUnfinished && !result) continue;
        out.push(
          { type: "tool.open", runHandle: run, callId: part.id, name: part.name ?? "tool", args: part.arguments },
          {
            type: "tool.close",
            runHandle: run,
            callId: part.id,
            name: part.name ?? "tool",
            result: resultText(result),
            ...toolDetails(result),
            ...toolDiffs(result),
            ...toolImages(result),
            status: "completed",
          },
        );
      }
    }
  }
  /** Attach-time state: a run already in progress gets a synthetic handle. */
  hydrate(state: AttachState, handle: string, recovered = false): PrimeEvent[] {
    if (state.model) this.model = `${state.model.provider}/${state.model.id}`;
    this.contextWindow = state.contextUsage?.contextWindow ?? null;
    const out: PrimeEvent[] = [];
    if (state.contextUsage && state.contextUsage.tokens !== null)
      out.push({
        type: "context.window",
        used: state.contextUsage.tokens,
        size: state.contextUsage.contextWindow,
        ...this.autoCompact(state.contextUsage.contextWindow),
      });
    if (state.isQuotaParked === true) {
      this.parked = true;
      out.push(
        ...quotaState({
          parked: true,
          resumeAt: null,
          reason: "Provider quota reached; the session resumes automatically",
        }).map((delta) => ({ type: "delta", delta }) as const),
      );
    }
    this.name = state.sessionName ?? undefined;
    // After a recovery the fallback was already told.
    if (state.modelFallbackMessage && !recovered)
      out.push({
        type: "delta",
        delta: { kind: "provider.warning", category: "config", summary: state.modelFallbackMessage },
      });
    if (state.isStreaming && !this.run) {
      this.run = handle;
      out.push({ type: "run.started", runHandle: handle });
    }
    return out;
  }
  /** A manual compaction is its own run; settle() closes it when the compact command answers. compaction_end already reported its outcome, so the command's rejection is only kept when no event did. */
  compact(handle: string): PrimeEvent[] {
    const out = this.finish("interrupted");
    this.run = handle;
    this.compacting = "started";
    out.push({ type: "run.started", runHandle: handle });
    return out;
  }
  settle(error?: string): PrimeEvent[] {
    if (this.compacting !== "ended") return this.finish(error ? "failed" : "completed", error);
    return this.finish(this.aborted ? "interrupted" : this.failure ? "failed" : "completed");
  }

  /** The bridge is about to rename the session to bb's thread title: the session_info_changed it causes is not a rename from outside. */
  noteRename(title: string): void {
    this.requestedNames = [title];
  }

  private autoCompact(size: number | null): { autoCompact?: AutoCompact } {
    if (this.autoCompactPercent === undefined || size === null || !this.model) return {};
    return {
      autoCompact: {
        atTokens: Math.floor((size * this.autoCompactPercent) / 100),
        model: this.model,
        sessionId: this.sessionId,
      },
    };
  }

  /**
   * The start of another client's turn is held back across its first frames, so a prompt that began it can be shown as a new turn of the user's (bb tags a message sent into an open turn "Steer"). `awaitingEcho` keeps it held until the bridge has had bb take the prompt.
   */
  private deferred?: string;
  awaitingEcho = false;
  /** Set by the bridge, which can have bb take a prompt as a new turn before the run opens. */
  holdForeignStart = false;
  /** Hold a run's end for a moment, as `holdForeignStart` does, without holding another client's run start. */
  holdRunEnd = false;
  startRun(): PrimeEvent[] {
    const run = this.deferred;
    this.deferred = undefined;
    this.awaitingEcho = false;
    return run ? [{ type: "run.started", runHandle: run }] : [];
  }
  /**
   * An `agent_end` held back until the daemon says what follows. Prime sends a `session_action_update` after an `agent_end` only when its
   * queue changed, so the bridge also asks the daemon (`get_state`: streaming? queued steers?) and ends the run when nothing follows;
   * the next `agent_start` continues the run, an update with nothing following ends it, and any other event ends it too.
   */
  pendingEnd = false;
  /** Identifies the held end even when a continuation reuses the same run handle. */
  heldEndId = 0;
  private endStatus: RunStatus = "completed";
  /** The held run was ended by an abort: the daemon suspends its queue then, so queued input does not mean a run follows. */
  get endedByAbort(): boolean {
    return this.pendingEnd && this.endStatus === "interrupted";
  }
  /** A bb call (a question to the user) is waiting for its answer: the held run does not end on the daemon's say-so, so bb keeps showing the thread as running. */
  holdEnd = false;
  private continuing = false;
  /** The held run ends: the daemon was asked and nothing is running or queued. */
  flushEnd(): PrimeEvent[] {
    if (!this.pendingEnd) return [];
    return this.finish(this.endStatus);
  }
  apply(frame: SessionEvent): PrimeEvent[] {
    const e = frame.event;
    if (this.pendingEnd && e.type === "session_action_update") {
      if (nothingFollows(e.actions) && !this.holdEnd) {
        this.pendingEnd = false;
        return [...this.finish(this.endStatus), ...this.applyFrame(frame)];
      }
      return this.applyFrame(frame);
    }
    if (this.pendingEnd) {
      this.pendingEnd = false;
      if (e.type === "agent_start") this.continuing = true;
      else return [...this.finish(this.endStatus), ...this.apply(frame)];
    }
    const role = (e.message as { role?: string } | undefined)?.role;
    const first =
      this.deferred &&
      !this.awaitingEcho &&
      e.type !== "turn_start" &&
      !(e.type === "message_start" && role === "user") &&
      !(e.type === "message_end" && role === "user");
    const out = this.applyFrame(frame);
    if (this.deferred && out.some((ev) => ev.type === "user.message")) this.awaitingEcho = true;
    return first ? [...this.startRun(), ...out] : out;
  }
  /** A prompt bb could not send as the user's own message, shown as a quote. */
  quote(runHandle: string, text: string): PrimeEvent[] {
    const itemId = `q${this.quotes++}`;
    return this.promptMessage(runHandle, text, itemId);
  }
  private quotes = 0;
  /** Whether the roster still shows a subagent working after its record says it ended. */
  childWorking?: (rlmChildId: string) => boolean;
  /** Set when attaching to a session that is working: a tool call still running is left out of the history, `inFlight` opens it in the live run. */
  skipUnfinished = false;
  /** The tool calls of the last assistant message that have no result yet, opened in the run in progress so its tool_execution_end closes them under their own name. */
  inFlight(messages: TranscriptMessage[], run: string): PrimeEvent[] {
    const last = messages.findLast((m) => m.role === "assistant");
    const out: PrimeEvent[] = [];
    for (const part of Array.isArray(last?.content) ? last.content : []) {
      if (
        part.type !== "toolCall" ||
        !part.id ||
        messages.some((r) => r.role === "toolResult" && r.toolCallId === part.id)
      )
        continue;
      const name = part.name ?? "tool";
      this.tools.set(part.id, name);
      const code = (part.arguments as { code?: unknown } | undefined)?.code;
      if (name === "python_repl" && typeof code === "string") this.cellCode.set(part.id, code);
      out.push({ type: "tool.open", runHandle: run, callId: part.id, name, args: part.arguments });
    }
    return out;
  }
  /** Who the quoted prompts are from: "You" for a session's user, "Parent" for the task a subagent was given. */
  speaker = "You";
  private promptMessage(runHandle: string, text: string, itemId: string): PrimeEvent[] {
    const shown = text.length > 8000 ? `${text.slice(0, 8000)}\u2026` : text;
    return [
      { type: "message.open", runHandle, itemId, channel: "text" },
      {
        type: "message.close",
        runHandle,
        itemId,
        channel: "text",
        text: `**${this.speaker}**\n\n${shown.replace(/^/gm, "> ")}`,
      },
    ];
  }
  private applyFrame(frame: SessionEvent): PrimeEvent[] {
    this.sessionId = frame.activeSessionId;
    const e = frame.event;
    const out: PrimeEvent[] = [];
    if (e.type === "auto_retry_end") {
      const park = quotaPark(e.finalError);
      if (park) {
        this.parked = true;
        out.push(...quotaState(park).map((delta) => ({ type: "delta", delta }) as const));
      }
    }
    if (e.type === "auto_retry_end" && typeof e.restoredModel === "string")
      out.push({
        type: "delta",
        delta: {
          kind: "provider.warning",
          category: "general",
          summary: `Primary provider recovered \u2014 back on ${e.restoredModel}`,
        },
      });
    if (e.type === "agent_start" && this.parked) {
      this.parked = false;
      out.push(...quotaState(null).map((delta) => ({ type: "delta", delta }) as const));
    }
    if (e.type === "agent_start") {
      if (this.run && this.retrying) {
        this.retrying = false;
        this.failure = undefined;
        return out;
      }
      if (this.run && this.continuing) {
        this.continuing = false;
        return out;
      }
      if (this.run) out.push(...this.finish("interrupted"));
      this.foreignRun = this.pendingRun === undefined;
      this.run = this.pendingRun ?? `${frame.meta.cursor.generation}:${frame.meta.sequence}`;
      this.pendingRun = undefined;
      if (this.foreignRun && this.holdForeignStart) this.deferred = this.run;
      else out.push({ type: "run.started", runHandle: this.run });
      return out;
    }
    if (e.type === "message_start" && (e.message as { role?: string } | undefined)?.role === "custom") {
      return noticeViews(e.message as CustomMessage).flatMap((view, i) =>
        this.notice(view, `n${frame.meta.sequence}.${i}`, this.run),
      );
    }
    if (e.type === "session_info_changed" && typeof e.name === "string" && e.name && e.name !== this.name) {
      this.name = e.name;
      // The echo of a rename the bridge sent (also its `<title> (<id8>)` collision variant) is not news for bb.
      if (this.requestedNames.some((r) => e.name === r || (e.name as string).startsWith(`${r} (`))) return out;
      return [{ type: "delta", delta: { kind: "thread.name", name: e.name, source: "agent" } }];
    }
    if (e.type === "rlm_progress_note" && typeof e.message === "string")
      return [{ type: "progress.note", message: e.message }];
    if (e.type === "bash_start" || e.type === "bash_output" || e.type === "bash_end") return this.userBashEvent(frame);
    if (e.type === "rlm_child_update") {
      const child = e.child as ChildSnapshot;
      const open = ["running", "error", "failed", "cancelled"].includes(child.status)
        ? false
        : this.childWorking?.(child.id);
      return [childEvent(open ? { ...child, status: "running" } : child, this.run)];
    }
    if (e.type === "compaction_start") {
      this.summary = "";
      // A compaction another client runs while no turn is open is a run of its own in bb.
      const own = !this.run && !this.compacting;
      if (own) {
        this.run = `${frame.meta.cursor.generation}:${frame.meta.sequence}`;
        this.compacting = "started";
        this.foreignCompaction = true;
      }
      return [
        ...(own && this.run ? [{ type: "run.started" as const, runHandle: this.run }] : []),
        {
          type: "compaction.started",
          ...(this.run ? { runHandle: this.run } : {}),
          ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
          ...(typeof e.customInstructions === "string" ? { instructions: e.customInstructions } : {}),
        },
      ];
    }
    if (e.type === "compaction_summary_delta" && typeof e.delta === "string") {
      this.summary += e.delta;
      return [
        { type: "compaction.progress", ...(this.run ? { runHandle: this.run } : {}), text: this.summary.slice(-2000) },
      ];
    }
    if (e.type === "compaction_end") {
      const error = typeof e.errorMessage === "string" ? e.errorMessage : undefined,
        aborted = e.aborted === true,
        skipped = e.errorSeverity === "warning",
        result = e.result as { summary?: unknown; tokensBefore?: unknown } | null | undefined;
      if (this.compacting) {
        this.compacting = "ended";
        this.aborted = aborted;
        this.failure = error && !skipped ? error : undefined;
      }
      const ended: PrimeEvent = {
        type: "compaction.ended",
        ...(this.run ? { runHandle: this.run } : {}),
        aborted,
        ...(error ? { error } : {}),
        ...(skipped ? { skipped } : {}),
        ...(typeof result?.summary === "string" ? { summary: result.summary } : {}),
        ...(typeof result?.tokensBefore === "number" ? { tokensBefore: result.tokensBefore } : {}),
      };
      if (!this.foreignCompaction) return [ended];
      this.foreignCompaction = false;
      return [ended, ...this.finish(aborted ? "interrupted" : error && !skipped ? "failed" : "completed", error)];
    }
    if (!this.run) return out;
    const run = this.run;
    switch (e.type) {
      case "agent_end": {
        if (this.retrying) return out;
        const status: RunStatus =
          e.aborted === true || this.aborted ? "interrupted" : this.failure ? "failed" : "completed";
        // The daemon ends a run to take a steer and starts the next at once: bb keeps it one turn when the next one follows within a moment.
        if ((this.holdForeignStart || this.holdRunEnd) && status !== "failed") {
          this.pendingEnd = true;
          this.heldEndId++;
          this.endStatus = status;
          return out;
        }
        return this.finish(status, status === "failed" ? this.failure : undefined);
      }
      case "turn_end": {
        if (typeof e.error === "string" && e.aborted !== true) this.failure = e.error;
        return out;
      }
      case "auto_retry_start": {
        this.retrying = true;
        const backup = typeof e.backupModel === "string" ? e.backupModel : undefined;
        out.push({
          type: "run.retry",
          runHandle: run,
          attempt: Number(e.attempt),
          maxAttempts: Number(e.maxAttempts),
          message: typeof e.errorMessage === "string" ? e.errorMessage : "Provider error",
          errorInfo: classifyProviderError(typeof e.errorMessage === "string" ? e.errorMessage : "Provider error"),
          ...(backup && this.model ? { fallback: { from: this.model, to: backup } } : {}),
        });
        return out;
      }
      case "auto_retry_end": {
        this.retrying = false;
        if (e.aborted === true) this.aborted = true;
        else if (e.success === false && typeof e.finalError === "string") this.failure = e.finalError;
        return out;
      }
      case "message_start": {
        const message = e.message as AssistantMessage | undefined;
        if (message?.role === "assistant") this.message = `m${frame.meta.sequence}`;
        const prompt = this.foreignRun && e.message ? userText(e.message as TranscriptMessage) : "";
        if ((e.message as { role?: string } | undefined)?.role === "user" && prompt)
          out.push({ type: "user.message", runHandle: run, text: prompt });
        return out;
      }
      case "message_update": {
        const update = e.assistantMessageEvent as { type: string; delta?: string } | undefined;
        if (!this.message || !update) return out;
        const channel: Channel | undefined =
          update.type === "text_delta" ? "text" : update.type === "thinking_delta" ? "thinking" : undefined;
        if (!channel || !update.delta) return out;
        const itemId = `${this.message}:${channel}`;
        let item = this.open.get(itemId);
        if (!item) {
          item = { channel, text: "" };
          this.open.set(itemId, item);
          out.push({ type: "message.open", runHandle: run, itemId, channel });
        }
        item.text += update.delta;
        out.push({ type: "message.delta", runHandle: run, itemId, channel, text: update.delta });
        return out;
      }
      case "message_end": {
        const message = e.message as AssistantMessage | undefined;
        if (message?.role !== "assistant" || !this.message) return out;
        const final = (channel: Channel) =>
          message.content
            .filter((p) => p.type === channel)
            .map((p) => (channel === "text" ? p.text : p.thinking) ?? "")
            .join("");
        for (const [itemId, item] of this.open)
          if (itemId.startsWith(this.message + ":")) {
            out.push({
              type: "message.close",
              runHandle: run,
              itemId,
              channel: item.channel,
              text: final(item.channel) || item.text,
            });
            this.open.delete(itemId);
          }
        this.message = undefined;
        if (message.provider && message.model) this.model = `${message.provider}/${message.model}`;
        if (message.stopReason === "error") {
          this.failure = message.errorMessage ?? "Provider error";
          this.failureDetails = message.diagnostics?.find((x) => x.type === "provider_stream_failure")?.details;
        } else if (message.usage && message.stopReason !== "aborted")
          out.push({
            type: "message.usage",
            runHandle: run,
            usage: message.usage,
            contextWindow: this.contextWindow,
            ...this.autoCompact(this.contextWindow),
          });
        return out;
      }
      case "tool_execution_start": {
        const callId = String(e.toolCallId),
          name = String(e.toolName);
        this.tools.set(callId, name);
        const code = (e.args as { code?: unknown } | undefined)?.code;
        if (name === "python_repl" && typeof code === "string") this.cellCode.set(callId, code);
        out.push({ type: "tool.open", runHandle: run, callId, name, args: e.args });
        return out;
      }
      case "tool_execution_update": {
        const callId = String(e.toolCallId);
        const text = resultText(e.partialResult);
        if (this.tools.has(callId) && text) out.push({ type: "tool.progress", runHandle: run, callId, text });
        return out;
      }
      case "tool_execution_end": {
        const callId = String(e.toolCallId);
        const name = this.tools.get(callId) ?? (typeof e.toolName === "string" ? e.toolName : "tool");
        if (!this.tools.has(callId)) out.push({ type: "tool.open", runHandle: run, callId, name });
        this.tools.delete(callId);
        this.toolCalls++;
        const exitCode = (e.result as ToolResult | undefined)?.details?.exitCode;
        out.push({
          type: "tool.close",
          runHandle: run,
          callId,
          name,
          result: resultText(e.result),
          ...(typeof exitCode === "number" ? { exitCode } : {}),
          ...toolDetails(e.result),
          ...toolDiffs(e.result),
          ...toolImages(e.result),
          status: e.isError ? "failed" : "completed",
        });
        const background = this.backgroundTask(run, callId, resultText(e.result));
        if (background) out.push(background);
        out.push(...this.inboxCompletions((e.result as ToolResult | undefined)?.details?.inboxMessages));
        this.cellCode.delete(callId);
        return out;
      }
      default:
        logOnce(`ignoring daemon event ${e.type}`);
        return out;
    }
  }

  /**
   * A cell the daemon auto-backgrounded becomes one stoppable bb background task, closed by its cell-done row, by the inbox message
   * the agent read (`details.inboxMessages`), or by `cellFinished`. The daemon names the parked cell only in the result text
   * ("auto-backgrounded (cell <id>)"); a kernel shell comes from `kernelShells` (`list_kernel_bash`), not from its printed repr.
   */
  private backgroundTask(run: string, callId: string, text: string): PrimeEvent | undefined {
    const cell = /auto-backgrounded \(cell ([\w-]+)\)/.exec(text);
    if (!cell) return undefined;
    const taskId = `cell:${cell[1]}`;
    const code = this.cellCode.get(callId) ?? "";
    // A cell parked on the user's answer is not a task: bb's question card is the surface.
    if (classifyCell(code) === "ask") return undefined;
    const command = previewIpythonCode(code).text || "python cell";
    this.background.set(taskId, command);
    this.parkedCells.set(callId, taskId);
    return { type: "background.open", runHandle: run, taskId, command };
  }

  /** The cell `callId` (a parked cell waiting on a `bb.ask_user` answer, say) is finishing: close its task. */
  cellFinished(callId: string | undefined): PrimeEvent[] {
    const taskId = callId === undefined ? undefined : this.parkedCells.get(callId);
    const command = taskId === undefined ? undefined : this.background.get(taskId);
    if (taskId === undefined || command === undefined) return [];
    this.parkedCells.delete(callId!);
    this.background.delete(taskId);
    return [
      { type: "background.close", ...(this.run ? { runHandle: this.run } : {}), taskId, command, status: "completed" },
    ];
  }

  /** The completion messages an `rlm.inbox.read()` cell returned: `cell-done` (meta.cellId, status) and `bash-done` (meta.pid, exitCode). */
  private inboxCompletions(messages: unknown): PrimeEvent[] {
    return (Array.isArray(messages) ? (messages as InboxMessage[]) : []).flatMap((m, i) =>
      typeof m.class === "string" && typeof m.text === "string"
        ? this.notice(messageView({ class: m.class, text: m.text }), `inbox:${m.id ?? i}`, this.run)
        : [],
    );
  }

  /**
   * The background tasks a row reports done: the completion row itself, or an inbox notice that carries the `[bash-done pid:N exit:M]` /
   * `[cell-done id:X status:S]` header of the messages it delivers (the agent reads those through `rlm.inbox.read`).
   */
  private finishedTasks(
    view: NoticeView,
  ): { taskId: string; status: "completed" | "failed" | "interrupted"; exitCode?: number; output: string }[] {
    if (view.task)
      return [{ ...view.task, ...(view.exitCode === undefined ? {} : { exitCode: view.exitCode }), output: view.text }];
    const tasks: ReturnType<DaemonEventAdapter["finishedTasks"]> = [];
    for (const m of view.text.matchAll(/\[bash-done pid:(\d+) exit:(-?\d+)\]/g)) {
      const exitCode = Number(m[2]);
      tasks.push({
        taskId: `shell:${m[1]}`,
        status: exitCode === 0 ? "completed" : "failed",
        exitCode,
        output: view.text,
      });
    }
    for (const m of view.text.matchAll(/\[cell-done id:(\S+) status:(\w+)/g))
      tasks.push({
        taskId: `cell:${m[1]}`,
        status: m[2] === "ok" ? "completed" : m[2] === "aborted" ? "interrupted" : "failed",
        output: view.text,
      });
    return tasks;
  }

  /** One displayed custom row, then the end of the background task it reports. A child's exit notice is a top-level row: bb counts rows nested under a card as subagents. */
  /** Tasks whose end the daemon already reported: a shell listing that still shows one running must not open it again. */
  private readonly closedTasks = new Set<string>();
  private notice(view: NoticeView, id: string, runHandle: string | undefined): PrimeEvent[] {
    // A row that arrives between turns (a refinement outcome) goes in a turn of its own that ends at once: bb takes an item only inside a turn.
    if (runHandle === undefined && view.glyph !== "TriangleAlert") {
      const own = `notice:${id}`;
      return [
        { type: "run.started", runHandle: own },
        ...this.notice(view, id, own),
        { type: "run.completed", runHandle: own, status: "completed" },
      ];
    }
    const out: PrimeEvent[] = [];
    let shown = true;
    for (const task of this.finishedTasks(view)) {
      const command = this.background.get(task.taskId);
      // The task's own row says it is done; a quiet notice adds nothing to a success.
      if (view.quiet && task.status === "completed" && (command !== undefined || this.closedTasks.has(task.taskId)))
        shown = false;
      // A shell may finish before an in-flight list_kernel_bash reply reports it running.
      if (command !== undefined || task.taskId.startsWith("shell:")) this.closedTasks.add(task.taskId);
      if (command === undefined) continue;
      this.background.delete(task.taskId);
      out.push({
        type: "background.close",
        ...(runHandle ? { runHandle } : {}),
        taskId: task.taskId,
        command,
        status: task.status,
        ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
        output: task.output,
      });
    }
    if (shown) out.unshift({ type: "notice", id, ...(runHandle ? { runHandle } : {}), ...view });
    return out;
  }

  /**
   * The session's kernel shells (`list_kernel_bash` activities). A cell that assigns its handle (`h = bash(...)`) prints nothing, so
   * the running shells are the only way to learn of them: each running one not yet reported opens a background task, and a reported
   * one the daemon no longer lists closes (its bash-done row normally got there first).
   */
  kernelShells(shells: { pid: number; command: string; status: string }[]): PrimeEvent[] {
    const out: PrimeEvent[] = [];
    const running = new Set<string>();
    for (const shell of shells) {
      if (!/^running/i.test(shell.status)) continue;
      const taskId = `shell:${shell.pid}`;
      running.add(taskId);
      if (this.background.has(taskId) || this.closedTasks.has(taskId)) continue;
      this.background.set(taskId, shell.command);
      out.push({
        type: "background.open",
        ...(this.run ? { runHandle: this.run } : {}),
        taskId,
        command: shell.command,
      });
    }
    for (const [taskId, command] of this.background)
      if (taskId.startsWith("shell:") && !running.has(taskId)) {
        this.background.delete(taskId);
        this.closedTasks.add(taskId);
        out.push({
          type: "background.close",
          ...(this.run ? { runHandle: this.run } : {}),
          taskId,
          command,
          status: "completed",
        });
      }
    return out;
  }

  /** A user bash run (`!cmd`) is its own run, like a manual compaction: the bridge opens it, `bash_end` closes it. */
  userBash(handle: string): PrimeEvent[] {
    const out = this.finish("interrupted");
    this.run = handle;
    this.bashRun = { id: "" };
    out.push({ type: "run.started", runHandle: handle });
    return out;
  }

  private userBashEvent(frame: SessionEvent): PrimeEvent[] {
    const e = frame.event;
    if (e.transient === true) return [];
    const out: PrimeEvent[] = [];
    if (e.type === "bash_start") {
      if (!this.run) {
        this.run = `bash:${frame.meta.sequence}`;
        this.bashRun = { id: "" };
        out.push({ type: "run.started", runHandle: this.run });
      }
      if (!this.bashRun) return out;
      this.bashRun.id = typeof e.runId === "string" ? e.runId : `b${frame.meta.sequence}`;
      out.push({
        type: "bash.start",
        runHandle: this.run,
        id: this.bashRun.id,
        command: typeof e.command === "string" ? e.command : "",
        excludeFromContext: e.excludeFromContext === true,
      });
      return out;
    }
    if (!this.run || !this.bashRun) return out;
    if (e.type === "bash_output") {
      if (typeof e.chunk === "string" && e.chunk)
        out.push({ type: "bash.output", runHandle: this.run, id: this.bashRun.id, text: e.chunk });
      return out;
    }
    const cancelled = e.cancelled === true;
    out.push({
      type: "bash.end",
      runHandle: this.run,
      id: this.bashRun.id,
      cancelled,
      truncated: e.truncated === true,
      ...(typeof e.exitCode === "number" ? { exitCode: e.exitCode } : {}),
      ...(typeof e.errorMessage === "string" ? { error: e.errorMessage } : {}),
    });
    out.push(...this.finish(cancelled ? "interrupted" : "completed"));
    return out;
  }

  interrupt(): PrimeEvent[] {
    return this.finish("interrupted");
  }

  private finish(status: RunStatus, error?: string): PrimeEvent[] {
    // A bb call that is still waiting (a question the user never answered, a hung tool) holds only the run it was made in.
    this.holdEnd = false;
    if (!this.run) return [];
    const run = this.run;
    const errorInfo = error ? classifyProviderError(error, this.failureDetails) : undefined;
    const out: PrimeEvent[] = this.deferred && !this.awaitingEcho ? this.startRun() : [];
    for (const [itemId, item] of this.open)
      out.push({ type: "message.close", runHandle: run, itemId, channel: item.channel, text: item.text });
    for (const [callId, name] of this.tools)
      out.push({ type: "tool.close", runHandle: run, callId, name, status: "interrupted" });
    this.open.clear();
    this.tools.clear();
    this.cellCode.clear();
    this.toolCalls = 0;
    this.message = undefined;
    this.run = undefined;
    this.retrying = false;
    this.failure = undefined;
    this.failureDetails = undefined;
    this.bashRun = undefined;
    this.aborted = false;
    this.compacting = false;
    this.pendingEnd = false;
    this.continuing = false;
    out.push({
      type: "run.completed",
      runHandle: run,
      status,
      ...(error && errorInfo ? { error, errorInfo } : {}),
    });
    return out;
  }
}
