import { useState } from "react";
import { experimental_SourceCode as SourceCode, type PluginTimelineRendererProps } from "@get-bb/plugin-sdk/app";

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
export function CellBody({ row, payload, presentation, Original }: PluginTimelineRendererProps) {
  const cell = row.toolName === "python_repl" ? cellPayload(payload) : null;
  const [all, setAll] = useState(false);
  if (!cell) return <Original />;
  const { shown, total } = visibleLines(cell.code, all);
  const failed = !!presentation?.detail;
  return (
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
}
