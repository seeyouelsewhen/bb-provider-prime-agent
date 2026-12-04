// How bb shows one kernel cell (`python_repl` call): the port of prime's TUI cell card
// (pa-tui tool_card/ipython.rs, ipython_details.rs, ipython/output.rs) onto bb's item shapes.
// Pure functions of the cell's code and its execution details; the translator calls them on item.open and item.close.
import type { DeltaItemShape, ThreadEventItemPresentation } from "@get-bb/plugin-sdk/provider-bridge";
import {
  extractBashSkillCommand,
  pythonStringLiteral,
  parseIpythonBashCell,
  previewBashCommand,
  previewIpythonCode,
  pythonStatementLines,
} from "./code-preview.js";
import type { FileDiff } from "./events.js";

export interface CellError {
  ename: string;
  evalue?: string;
  traceback?: string[];
}
/** One `agent_message.send` receipt the kernel attached to the cell (`sentAgentMessages`). */
export interface SentAgentMessage {
  id?: string;
  message?: string;
  deliveryStatus?: string;
  receiverRole?: string;
  target?: { sessionName?: string; activeSessionId?: string; sessionId?: string };
}
/** The `details` of a settled `python_repl` result, as pa-core builds them. */
export interface CellDetails {
  status?: string;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  result?: string;
  backgroundOutput?: string;
  error?: CellError;
  errorEname?: string;
  diffs?: FileDiff[];
  sentAgentMessages?: SentAgentMessage[];
  bashCommands?: { first: string; count: number; lines: number };
  /** The messages an `rlm.inbox.read()` in the cell returned (class, text, meta). */
  inboxMessages?: unknown[];
}
export type CellStatus = "running" | "completed" | "failed" | "interrupted";
export interface CellInput {
  code: string;
  status: CellStatus;
  /** The settled result's details; absent while the cell runs. */
  details?: CellDetails;
  /** The settled result's text blocks. */
  text?: string;
  /** Image blocks in the result (rendered as `imageView` rows below the cell). */
  imageCount?: number;
}
export type CellKind = "bash" | "edit" | "agentMessage" | "spawn" | "collect" | "ask" | "plan" | "python";
export interface CellView {
  kind: CellKind;
  item: DeltaItemShape;
  presentation: ThreadEventItemPresentation;
  /** The cell's output as the TUI's expanded card shows it (stdout, stderr, result, traceback, background output). */
  output: string;
}

const label = (pending: string, completed: string) => ({ pending, completed });
const SEP = " \u00b7 ";
/** bb's presentation title limit (plugin-sdk `presentationTitle`). */
const TITLE_MAX = 160;
/** The output kept on the item: the head and tail around an omission note. */
const OUTPUT_MAX = 16_000;

/** A cell renders as bash when the source lines its literal `bash()` commands span are at least half the cell's non-blank lines (TUI `BASH_DOMINANCE_DIVISOR`, counted from the code instead of the kernel's receipt). */
const BASH_DOMINANCE_DIVISOR = 2;

/** `formatDuration`: whole `ms` below a second, tenths above. */
export function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function stripReprQuotes(text: string): string {
  const trimmed = text.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"')))
  )
    return trimmed.slice(1, -1);
  return trimmed;
}

/** True when `text` is the edit skill's "Edited <path>" confirmation for one of the cell's diffs. */
export function isEditConfirmation(text: string | undefined, diffs: FileDiff[]): boolean {
  if (text === undefined) return false;
  const stripped = stripReprQuotes(text);
  return diffs.some((diff) => stripped === `Edited ${diff.path}`);
}

/** True when `text` is the `agent_message.send` receipt dict of one of the cell's sent messages. */
export function isAgentMessageReceipt(text: string | undefined, messages: SentAgentMessage[]): boolean {
  if (text === undefined || messages.length === 0) return false;
  const stripped = stripReprQuotes(text);
  return messages.some(
    (m) =>
      typeof m.id === "string" && (stripped.startsWith(`{'id': '${m.id}`) || stripped.startsWith(`{"id": "${m.id}`)),
  );
}

/** One sent receipt: body, delivered vs queued, and the counterpart's display name (name, active session id, session id, `unknown`). */
export function parseSentAgentMessage(
  value: unknown,
): { message: string; delivered: boolean; counterpart: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const sent = value as SentAgentMessage;
  if (typeof sent.message !== "string") return undefined;
  const target = sent.target ?? {};
  const counterpart =
    [target.sessionName, target.activeSessionId, target.sessionId].find((n) => typeof n === "string" && n.trim()) ??
    "unknown";
  return { message: sent.message, delivered: sent.deliveryStatus === "delivered", counterpart };
}

/** A background shell handle repr in the result: `<BashHandle pid=N running|exit_code=K command='...'>`. */
export function readBackgroundShell(result: string | undefined): { exitCode?: number; command: string } | undefined {
  if (result === undefined) return undefined;
  const m = /^<BashHandle (?:persistent )?pid=(\d+) (running|exit_code=(-?\d+)) command=(.*)>$/s.exec(result.trim());
  if (!m || Number(m[1]) === 0) return undefined;
  const command = pythonStringLiteral(m[4]!);
  if (command === undefined) return undefined;
  return m[2] === "running" ? { command } : { exitCode: Number(m[3]), command };
}

/** An awaited shell's result repr: `BashResult(exit_code=K, output='...', duration=...)`. */
function readBashResultExit(result: string | undefined): number | undefined {
  const m = result === undefined ? null : /^BashResult\(exit_code=(-?\d+),/.exec(result.trim());
  return m ? Number(m[1]) : undefined;
}

const nonBlankLines = (text: string): number => text.split("\n").filter((line) => line.trim()).length;

/** Every literal `bash("...")` command in the cell, in source order. */
export function literalBashCommands(code: string): string[] {
  const cell = parseIpythonBashCell(code);
  if (cell) return [cell.body];
  const statements = pythonStatementLines(code);
  const raw = code.split("\n");
  const commands: string[] = [];
  statements.forEach((statement, i) => {
    if (!/(?:^|[^\w.])(?:rlm\.)?bash\s*\(/.test(statement)) return;
    const command = extractBashSkillCommand([statement, ...raw.slice(i + 1)].join("\n"));
    if (command !== undefined) commands.push(command);
  });
  return commands;
}

/** The cell's bash commands when they dominate it (the TUI's bash-mode card), else undefined. */
export function dominantBash(code: string): { first: string; count: number } | undefined {
  const commands = literalBashCommands(code);
  const first = commands[0];
  if (first === undefined) return undefined;
  const bashLines = commands.reduce((n, c) => n + c.split("\n").length, 0);
  const cellLines = nonBlankLines(parseIpythonBashCell(code)?.body ?? code);
  return bashLines * BASH_DOMINANCE_DIVISOR >= cellLines ? { first, count: commands.length } : undefined;
}

/** The kind a cell has from its code alone, so item.open and item.close agree on the item shape. */
export function classifyCell(code: string): CellKind {
  if (dominantBash(code)) return "bash";
  const statements = pythonStatementLines(code).join("\n");
  if (/(?:^|[^\w.])edit(?:\.run)?\s*\(/m.test(statements)) return "edit";
  if (/(?:^|[^\w.])agent_message(?:\.send)?\s*\(/m.test(statements)) return "agentMessage";
  if (/(?:^|[^\w.])rlm\.spawn\s*\(/m.test(statements)) return "spawn";
  if (/(?:^|[^\w.])rlm\.collect\s*\(/m.test(statements)) return "collect";
  if (/(?:^|[^\w.])bb\.ask_(?:user|form)\s*\(/m.test(statements)) return "ask";
  if (/(?:^|[^\w.])bb\.plan\s*\(/m.test(statements)) return "plan";
  return "python";
}

/** What a cell that asks the user a question is about: the header of the first form question, else the first prompt, else the question text. */
export function askTitle(code: string): string | undefined {
  const header = /["']header["']\s*:\s*(["'])((?:(?!\1).)+)\1/.exec(code)?.[2];
  const prompt =
    /["']prompt["']\s*:\s*(["'])((?:(?!\1).)+)\1/.exec(code)?.[2] ??
    /bb\.ask_user\(\s*(["'])((?:(?!\1).)+)\1/.exec(code)?.[2];
  return header ?? prompt;
}

// ---- output ----

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const stripAnsi = (text: string): string => text.replace(ANSI_ESCAPE, "");
export const normalizeErrorDetails = (text: string): string =>
  stripAnsi(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();

const startsStackContext = (line: string): boolean =>
  line.startsWith("Traceback ") ||
  (line.startsWith("File ") && line.includes(", line ")) ||
  (line.startsWith("Cell In[") && line.includes(", line ")) ||
  line.startsWith("---->");
const isStackContextLine = (raw: string): boolean =>
  startsStackContext(raw.trimStart()) || raw.startsWith(" ") || raw.startsWith("\t");

/** The first line, or the last non-stack-context line when the error opens with a traceback. */
export function summarizeErrorDetails(text: string): string {
  const lines = normalizeErrorDetails(text)
    .split("\n")
    .filter((line) => line.trim());
  if (lines.length === 0) return "Error";
  if (lines.length > 1 && startsStackContext(lines[0]!.trim())) {
    const last = [...lines].reverse().find((line) => !isStackContextLine(line));
    return last ? last.trim() : "Error";
  }
  return lines[0]!.trim();
}

/** The error summary for a cell that failed without a traceback (`<ename>: <value>` when the value is short). */
export function formatCellErrorSummary(error: CellError): string {
  const value = normalizeErrorDetails(error.evalue ?? "");
  if (!value.trim()) return error.ename;
  const summary = summarizeErrorDetails(value);
  if (summary === "Error" || summary.length > 48) return error.ename;
  return `${error.ename}: ${summary}`;
}

/** The lines before the traceback opener are ordinary output; the rest is the traceback. */
function splitTraceback(
  text: string,
  errorName: string | undefined,
): { output: string; traceback: string } | undefined {
  const normalized = normalizeErrorDetails(text);
  if (!normalized.trim()) return undefined;
  const lines = normalized.split("\n");
  let index = lines.findIndex((line) => line.includes("Traceback (most recent call last):"));
  if (index < 0 && errorName) index = lines.findIndex((line) => line.trimStart().startsWith(`${errorName}:`));
  if (index < 0) return undefined;
  return { output: lines.slice(0, index).join("\n").trimEnd(), traceback: lines.slice(index).join("\n").trim() };
}

function bounded(text: string): string {
  if (text.length <= OUTPUT_MAX) return text;
  const head = Math.floor(OUTPUT_MAX * 0.75);
  const tail = OUTPUT_MAX - head;
  return `${text.slice(0, head)}\n\u2026 ${text.length - OUTPUT_MAX} characters omitted \u2026\n${text.slice(-tail)}`;
}

/** The cell's output as the TUI's expanded card lists it; `no output` for a settled cell that printed nothing. */
export function renderOutput(input: CellInput): string {
  const d = input.details ?? {};
  const diffs = d.diffs ?? [];
  const sent = d.sentAgentMessages ?? [];
  const text = input.text ?? "";
  const isError = input.status === "failed";
  const structured =
    d.stdout !== undefined || d.stderr !== undefined || d.result !== undefined || d.error !== undefined;
  const traceback =
    !structured && (isError || d.status === "error") ? splitTraceback(text, d.errorEname ?? d.error?.ename) : undefined;
  const sections: string[] = [];
  if (structured) {
    if (d.stdout?.trim() && !isEditConfirmation(d.stdout, diffs)) sections.push(normalizeErrorDetails(d.stdout));
    if (d.stderr?.trim()) sections.push(normalizeErrorDetails(d.stderr));
    if (
      d.result?.trim() &&
      !isEditConfirmation(d.result, diffs) &&
      !isAgentMessageReceipt(d.result, sent) &&
      !readBackgroundShell(d.result)
    )
      sections.push(normalizeErrorDetails(d.result));
  } else if (traceback) {
    if (traceback.output) sections.push(traceback.output);
  } else if (text.trim() && !isAgentMessageReceipt(text, sent)) sections.push(normalizeErrorDetails(text));
  if (d.error)
    sections.push(d.error.traceback?.length ? d.error.traceback.join("\n") : formatCellErrorSummary(d.error));
  else if (traceback) sections.push(traceback.traceback);
  const background = structured ? d.backgroundOutput?.trim() : undefined;
  if (background) sections.push(`[background output (unattributed)]\n${normalizeErrorDetails(background)}`);
  const images = input.imageCount ?? 0;
  if (images > 0) sections.push(`${images} ${images === 1 ? "image" : "images"} rendered below`);
  if (sections.length === 0)
    return input.details && diffs.length === 0 && sent.length === 0 && !readBackgroundShell(d.result)
      ? "no output"
      : "";
  return bounded(sections.join("\n"));
}

/** The one-line error of a failed cell: the kernel's error record, else the last line of the traceback in the text. */
export function errorSummary(input: CellInput): string | undefined {
  const d = input.details ?? {};
  if (d.error) return formatCellErrorSummary(d.error);
  if (input.status !== "failed") return undefined;
  const text = input.text ?? "";
  const traceback = splitTraceback(text, d.errorEname);
  const source = traceback?.traceback || text || renderOutput(input);
  return source.trim() ? summarizeErrorDetails(source) : undefined;
}

// ---- summary line ----

/** `↑ in ↓ out lines`: non-blank input lines; output lines from the structured fields (edits show the diff, so count zero). */
function lineCounts(input: CellInput): string | undefined {
  const d = input.details ?? {};
  const inputLines = nonBlankLines(parseIpythonBashCell(input.code)?.body ?? input.code);
  const sent = d.sentAgentMessages ?? [];
  const result = isAgentMessageReceipt(d.result, sent) || readBackgroundShell(d.result) ? undefined : d.result;
  const structured = [d.stdout, d.stderr, result, d.backgroundOutput]
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .join("\n");
  const text = input.text ?? "";
  const outputText = structured.trim() ? structured : isAgentMessageReceipt(text, sent) ? "" : text;
  const output = d.diffs?.length || !outputText.trim() ? 0 : outputText.trim().split("\n").length;
  const segments = [...(inputLines > 0 ? [`\u2191 ${inputLines}`] : []), ...(output > 0 ? [`\u2193 ${output}`] : [])];
  return segments.length ? `${segments.join(" ")} lines` : undefined;
}

function title(parts: (string | undefined)[]): string {
  const text = parts
    .filter((p): p is string => !!p)
    .join(SEP)
    .split("\n", 1)[0]!
    .trim();
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}\u2026` : text;
}

/** The TUI collapsed line without its status marker: language, preview, line counts, duration, error name, exit code. */
function pythonSummary(input: CellInput, background: ReturnType<typeof readBackgroundShell>): string {
  const d = input.details ?? {};
  const code = input.code.trimEnd();
  const preview = previewIpythonCode(code);
  const isBashCell = parseIpythonBashCell(code) !== undefined;
  const language = preview.language === "bash" ? "bash" : isBashCell ? `bash${SEP}python` : "python";
  const ename = d.error?.ename ?? d.errorEname;
  const exit =
    background?.exitCode !== undefined && background.exitCode !== 0 ? `exit ${background.exitCode}` : undefined;
  const duration =
    d.durationMs === undefined
      ? undefined
      : background
        ? `cell ${formatDuration(d.durationMs)}`
        : formatDuration(d.durationMs);
  const lead = language === "python" ? undefined : language;
  if (cellFailed(input)) {
    const failed = title([lead, preview.text || undefined, ename]);
    if (failed) return failed;
  }
  return title([lead, preview.text || undefined, lineCounts(input), duration, ename, exit]);
}

/** The call failed, or the kernel reported an error for a call that returned. */
const cellFailed = (input: CellInput): boolean =>
  input.status === "failed" || input.details?.status === "error" || input.details?.error !== undefined;

/** Every statement of the cell is an import or an `edit(...)` call: bb shows the nested file change alone. */
function onlyEdits(code: string): boolean {
  const statements = pythonStatementLines(code).map((line) => line.trim());
  return (
    statements.length > 0 &&
    statements.every((line) =>
      /^(?:from\s+\S+\s+import\b|import\s|(?:\w+\s*=\s*)?(?:await\s+)?edit(?:\.run)?\s*\()/.test(line),
    )
  );
}

function agentMessageTitle(code: string, sent: SentAgentMessage[]): string | undefined {
  const receipts = sent.map(parseSentAgentMessage).filter((r) => r !== undefined);
  if (receipts.length) {
    const names = [...new Set(receipts.map((r) => r.counterpart))].join(", ");
    const statuses = [...new Set(receipts.map((r) => (r.delivered ? "delivered" : "queued")))].join(", ");
    return title([names, statuses]);
  }
  const target =
    /receiver_name\s*=\s*(["'])([^"'\n]+)\1/.exec(code)?.[2] ??
    /receiver_role\s*=\s*(["'])([^"'\n]+)\1/.exec(code)?.[2];
  return target ? title([target]) : undefined;
}

function spawnTitle(code: string): string | undefined {
  const name = /name\s*=\s*(["'])([^"'\n]+)\1/.exec(code)?.[2];
  return name ? title([name]) : "agent";
}

/** The bb item and presentation for one cell. */
export function cellView(input: CellInput): CellView {
  const kind = classifyCell(input.code);
  const d = input.details ?? {};
  const output = renderOutput(input);
  const bash = kind === "bash" ? dominantBash(input.code) : undefined;
  const background = readBackgroundShell(d.result);
  if (bash) {
    // The daemon's own extraction of the first command, once the cell settled; the source scan before that.
    const first = d.bashCommands?.first || bash.first;
    const count = d.bashCommands?.count ?? bash.count;
    const exitCode = background?.exitCode ?? readBashResultExit(d.result);
    const item: DeltaItemShape = {
      type: "command",
      command: first,
      cwd: "",
      ...(output && output !== "no output" ? { aggregatedOutput: output } : {}),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(d.durationMs === undefined ? {} : { durationMs: d.durationMs }),
    };
    const preview = previewBashCommand(first);
    const presentation: ThreadEventItemPresentation = {
      label: { pending: "Running command", completed: "Ran command" },
      icon: { glyph: "Terminal" },
      title: title([preview.text || first, count > 1 ? `+${count - 1} more` : undefined]),
    };
    return { kind, item, presentation, output };
  }
  const summary = pythonSummary(input, background);
  const failed = cellFailed(input);
  const specific = failed
    ? undefined
    : kind === "agentMessage"
      ? agentMessageTitle(input.code, d.sentAgentMessages ?? [])
      : kind === "spawn"
        ? spawnTitle(input.code)
        : kind === "collect"
          ? "agents"
          : kind === "ask"
            ? askTitle(input.code)
            : undefined;
  const glyph = kind === "agentMessage" ? "Sent" : kind === "spawn" || kind === "collect" ? "UserRound" : "Code";
  const verbs: Partial<Record<CellKind, [string, string]>> = {
    agentMessage: ["Messaging", "Messaged"],
    spawn: ["Spawning", "Spawned"],
    collect: ["Collecting", "Collected"],
    ask: ["Asking you", "Asked you"],
    plan: ["Updating plan", "Updated plan"],
    python: ["Running", "Ran"],
    bash: ["Running", "Ran"],
  };
  const [pending, completed] = verbs[kind] ?? ["Running", "Ran"];
  const error = errorSummary(input);
  const item: DeltaItemShape = {
    type: "tool",
    tool: "python_repl",
    args: { code: input.code },
    ...(output ? { result: output } : {}),
    ...(error === undefined ? {} : { error }),
    ...(d.durationMs === undefined ? {} : { durationMs: d.durationMs }),
  };
  const presentation: ThreadEventItemPresentation = {
    label: failed ? label(pending, "Failed") : label(pending, completed),
    icon: { glyph },
    ...((specific ?? summary) ? { title: specific ?? summary } : {}),
    ...(error === undefined ? {} : { detail: error.slice(0, 280) }),
    ...(kind === "edit" && onlyEdits(input.code) ? { suppress: true } : {}),
  };
  return { kind, item, presentation, output };
}
