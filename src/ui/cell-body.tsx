import { useState, type ReactNode } from "react";
import {
  experimental_SourceCode as SourceCode,
  Markdown,
  useBbNavigate,
  type PluginTimelineRendererProps,
} from "@get-bb/plugin-sdk/app";
import { SENT_PREFIX } from "../cell.js";
import { useRead } from "./rpc.js";

export type Tone = "error" | "frame" | "plain";

/**
 * The lines of a failed cell's output, toned. `summary` is the daemon's structured error summary ("<ename>: <evalue>", or the ename
 * alone for a long value) that the bridge puts in the row's presentation: the last line that starts with it is the exception line.
 * Only inside the traceback (after its "Traceback (most recent call last):" line, before the exception line) are the
 * `File "...", line N` frame lines dimmed; everything before and after stays plain.
 */
export function tracebackTones(output: string, summary: string): { text: string; tone: Tone }[] {
  const lines = output.split("\n");
  const wanted = summary.trim();
  const last = wanted ? lines.map((l) => l.trim()).findLastIndex((l) => l.startsWith(wanted)) : -1;
  const start = lines.findIndex((l) => l.startsWith("Traceback (most recent call last):"));
  return lines.map((text, i) => ({
    text,
    tone:
      i === last
        ? "error"
        : start !== -1 && last !== -1 && i > start && i < last && /^\s*File ".*", line \d+/.test(text)
          ? "frame"
          : "plain",
  }));
}

export interface SentMessage {
  to: string;
  text: string;
  role?: string;
  delivered: boolean;
}
/** The messages an agent_message cell sent, carried in the row's presentation once the cell settled (see SENT_PREFIX). */
export function sentMessages(detail: string | undefined): SentMessage[] {
  if (!detail?.startsWith(SENT_PREFIX)) return [];
  try {
    const parsed: unknown = JSON.parse(detail.slice(SENT_PREFIX.length));
    return (Array.isArray(parsed) ? parsed : []).filter(
      (m): m is SentMessage => typeof m?.to === "string" && typeof m?.text === "string",
    );
  } catch {
    return [];
  }
}
/** What a python_repl tool row carries: the call's arguments and its output text. */
export function cellPayload(payload: unknown): { code: string; output: string } | null {
  const { arguments: args, output } = (payload ?? {}) as { arguments?: { code?: unknown }; output?: unknown };
  return typeof args?.code === "string" ? { code: args.code, output: typeof output === "string" ? output : "" } : null;
}

const PREVIEW_LINES = 30;

/** The lines of a cell to show: all of them, or the first PREVIEW_LINES (long cells stay bounded until opened). */
export function visibleLines(code: string, all: boolean): { shown: string[]; total: number } {
  const lines = code.trim().split("\n");
  return { shown: all ? lines : lines.slice(0, PREVIEW_LINES), total: lines.length };
}

const TONE_CLASS: Record<Tone, string> = { error: "text-destructive", frame: "text-subtle-foreground", plain: "" };

/**
 * The expanded body of a kernel cell: its code in bb's own highlighted source viewer (bounded to the first lines until opened), then
 * its output; a failed cell's traceback gets the tones above. The row's header, grouping and status stay bb's; any other tool keeps
 * bb's default body. The viewer caches its render by path, so each row (and shown length) has its own.
 */
/** What an inbox message row carries: the sender (a subagent has a thread to open), its class and its text. */
export function messagePayload(
  payload: unknown,
): { from?: string; relation?: string; cls: string; output: string } | null {
  const { arguments: args, output } = (payload ?? {}) as { arguments?: Record<string, unknown>; output?: unknown };
  return args && typeof args.class === "string"
    ? {
        cls: args.class,
        ...(typeof args.from === "string" ? { from: args.from } : {}),
        ...(typeof args.relation === "string" ? { relation: args.relation } : {}),
        output: typeof output === "string" ? output : "",
      }
    : null;
}

function OpenChild({ threadId, name }: { threadId: string; name: string }) {
  const navigate = useBbNavigate();
  const child = useRead("childThread", { threadId, name }).data?.threadId;
  if (!child) return null;
  return (
    <button
      type="button"
      className="self-start text-muted-foreground underline"
      onClick={() => navigate.toThread(child)}
    >
      Open {name}
    </button>
  );
}

/** The body of an inbox message row: prose as Markdown, a finished background job's output as text, and a link to the subagent it came from. */
function MessageBody({
  message,
  threadId,
  Original,
}: {
  message: NonNullable<ReturnType<typeof messagePayload>>;
  threadId: string;
  Original: PluginTimelineRendererProps["Original"];
}) {
  if (!message.output) return <Original />;
  const code = message.cls === "bash-done" || message.cls === "cell-done";
  return (
    <div className="flex flex-col gap-2 text-sm">
      {code ? (
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border px-3 py-2 font-mono text-xs text-muted-foreground">
          {message.output}
        </pre>
      ) : (
        <Markdown content={message.output} />
      )}
      {message.from && message.relation === "child" ? <OpenChild threadId={threadId} name={message.from} /> : null}
    </div>
  );
}

/** The body of a sent-message row: each message as prose under its recipient, a link to a subagent it went to, and the code on request. */
function SentBody({ messages, threadId, code }: { messages: SentMessage[]; threadId: string; code: ReactNode }) {
  const [showCode, setShowCode] = useState(false);
  return (
    <div className="flex flex-col gap-2 text-sm">
      {messages.map((m, i) => (
        <div key={i} className="flex flex-col gap-1">
          {messages.length > 1 ? <div className="text-xs font-medium text-muted-foreground">To {m.to}</div> : null}
          <Markdown content={m.text} />
          {m.role === "child" ? <OpenChild threadId={threadId} name={m.to} /> : null}
        </div>
      ))}
      <button
        type="button"
        className="self-start text-xs text-muted-foreground underline"
        onClick={() => setShowCode(!showCode)}
      >
        {showCode ? "Hide code" : "Show code"}
      </button>
      {showCode ? code : null}
    </div>
  );
}

export function CellBody({ row, payload, presentation, thread, Original }: PluginTimelineRendererProps) {
  if (row.toolName === "refinement_outcome") {
    const { output } = (payload ?? {}) as { output?: unknown };
    return typeof output === "string" && output ? (
      <pre className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{output}</pre>
    ) : (
      <Original />
    );
  }
  const message = row.toolName === "inbox_message" ? messagePayload(payload) : null;
  const cell = row.toolName === "python_repl" ? cellPayload(payload) : null;
  const [all, setAll] = useState(false);
  if (message) return <MessageBody message={message} threadId={thread.id} Original={Original} />;
  if (!cell) return <Original />;
  const { shown, total } = visibleLines(cell.code, all);
  const messages = sentMessages(presentation?.detail);
  const failed = !!presentation?.detail && !messages.length;
  const code = (
    <div className="flex flex-col gap-2 text-xs">
      <div className="overflow-hidden rounded-md border border-border">
        <SourceCode content={shown.join("\n")} path={`cell-${row.id}-${shown.length}.py`} overflow="wrap" />
      </div>
      {total > PREVIEW_LINES ? (
        <button type="button" className="self-start text-muted-foreground underline" onClick={() => setAll(!all)}>
          {all ? "Show fewer lines" : `Show all ${total} lines`}
        </button>
      ) : null}
      {cell.output ? (
        <pre
          className={`max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border px-3 py-2 font-mono ${failed ? "text-foreground" : "text-muted-foreground"}`}
        >
          {failed
            ? tracebackTones(cell.output, presentation?.detail ?? "").map(({ text, tone }, i) => (
                <div key={i} className={TONE_CLASS[tone]}>
                  {text || " "}
                </div>
              ))
            : cell.output}
        </pre>
      ) : null}
    </div>
  );
  return messages.length ? <SentBody messages={messages} threadId={thread.id} code={code} /> : code;
}
