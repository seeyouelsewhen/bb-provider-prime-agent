// Events consumed by the delta translator. Produced by the daemon event adapter.
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import type { CellDetails } from "./cell.js";
import type { NoticeView } from "./notice.js";
export type Channel = "text" | "thinking";
/** bb's error class for `provider.error` (`errorInfo`): retry, billing and sign-in handling key on it. */
export type ErrorInfo = NonNullable<Extract<ThreadDelta, { kind: "provider.error" }>["errorInfo"]>;
/** Where the daemon compacts on its own (a percent of the window: `compaction.thresholdPercent`), for bb's context meter line. */
export interface AutoCompact {
  atTokens: number;
  model: string;
  sessionId: string;
}
export type RunStatus = "completed" | "interrupted" | "failed";
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  /** USD the daemon priced this message at. */
  cost?: { total: number };
}
/** One `edit()` call as the kernel reports it: absolute path and the rendered diff (`±<line> text`, ` <line> text` context, ` ...` gaps). */
export interface FileDiff {
  path: string;
  diff: string;
}
/** An image block of a tool result (`attach_image` in a cell): base64 bytes, as the daemon sends them. */
export interface ToolImage {
  data: string;
  mimeType: string;
}
export type PrimeEvent =
  | { type: "run.started"; runHandle: string; bare?: true }
  | {
      type: "run.completed";
      runHandle: string;
      status: RunStatus;
      error?: string;
      errorInfo?: ErrorInfo;
      providerCheckpointId?: string;
    }
  | {
      type: "run.retry";
      runHandle: string;
      attempt: number;
      maxAttempts: number;
      message: string;
      errorInfo?: ErrorInfo;
      fallback?: { from: string; to: string };
    }
  /** A prompt another client (the TUI) sent: bb shows it as a user message. */
  | { type: "user.message"; runHandle: string; text: string }
  | { type: "message.open"; runHandle: string; itemId: string; channel: Channel }
  | { type: "message.delta"; runHandle: string; itemId: string; channel: Channel; text: string }
  | { type: "message.close"; runHandle: string; itemId: string; channel: Channel; text: string }
  | {
      type: "message.usage";
      runHandle: string;
      usage: TokenUsage;
      contextWindow: number | null;
      autoCompact?: AutoCompact;
    }
  /** Everything a session used before this thread attached to it. */
  | { type: "usage.baseline"; usage: TokenUsage; cost: number }
  | { type: "context.window"; used: number; size: number | null; autoCompact?: AutoCompact }
  | { type: "tool.open"; runHandle: string; callId: string; name: string; args?: unknown }
  | { type: "tool.progress"; runHandle: string; callId: string; text: string }
  | {
      type: "tool.close";
      runHandle: string;
      callId: string;
      name: string;
      result?: string;
      exitCode?: number;
      /** The kernel cell's execution details (`python_repl` results). */
      details?: CellDetails;
      diffs?: FileDiff[];
      images?: ToolImage[];
      status: "completed" | "failed" | "interrupted";
    }
  | { type: "compaction.started"; runHandle?: string; reason?: string; instructions?: string }
  | { type: "compaction.progress"; runHandle?: string; text: string }
  | {
      type: "compaction.ended";
      runHandle?: string;
      aborted: boolean;
      error?: string;
      skipped?: boolean;
      summary?: string;
      tokensBefore?: number;
    }
  /** A kernel shell that outlives its cell (`<BashHandle pid=N running>`): one stoppable bb `backgroundTask`, `taskId` = `shell:<pid>`. */
  | { type: "background.open"; runHandle?: string; taskId: string; command: string; cell?: string }
  | {
      type: "background.close";
      runHandle?: string;
      taskId: string;
      command: string;
      status: "completed" | "failed" | "interrupted";
      exitCode?: number;
      output?: string;
    }
  /** A user bash run (`!cmd`, daemon `execute_bash`): `bash_start/output/end` as one `command` item in a run the bridge opened (`DaemonEventAdapter.userBash`). */
  | { type: "bash.start"; runHandle: string; id: string; command: string; excludeFromContext: boolean }
  | { type: "bash.output"; runHandle: string; id: string; text: string }
  | {
      type: "bash.end";
      runHandle: string;
      id: string;
      exitCode?: number;
      cancelled: boolean;
      truncated: boolean;
      error?: string;
    }
  /** `rlm_progress_note` on a subagent's own stream: the card's summary in its parent. */
  | { type: "progress.note"; message: string }
  /** The daemon's supervisor is going down (`daemon_closing`); `update` = it restarts to update and sessions resume. */
  | { type: "daemon.closing"; reason: string; update: boolean }
  | ({ type: "notice"; runHandle?: string; id: string } & NoticeView)
  | {
      type: "delegation";
      runHandle?: string;
      itemId: string;
      childHandle: string;
      label: string;
      status: "running" | "completed" | "failed" | "interrupted";
      summary?: string;
    }
  | { type: "delta"; delta: ThreadDelta };
