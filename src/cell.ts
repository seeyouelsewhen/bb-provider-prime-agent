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
  isPlumbingStatement,
  maskStringLiterals,
  pythonStatementLines,
} from "./code-preview.js";
import { recordKind, recordView, type RecordView } from "./cell-records.js";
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
  /** The names of the skills Prime loaded for this session (`get_commands`, `skill:<name>`); their kernel module is the name with `_` for `-`. */
  skills?: SkillInfo[];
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
/** bb keeps the arguments a row opened with, so the messages a cell sent (known only when it settles) travel in the presentation: this prefix marks them. */
export const SENT_PREFIX = "prime-sent:";
/** bb's presentation title limit (plugin-sdk `presentationTitle`). */
const TITLE_MAX = 160;
/** The output kept on the item: the head and tail around an omission note. */
const OUTPUT_MAX = 16_000;

/** A cell renders as bash when the source lines its literal `bash()` commands span are at least half the cell's non-blank lines (TUI `BASH_DOMINANCE_DIVISOR`, counted from the code instead of the kernel's receipt). */
const BASH_DOMINANCE_DIVISOR = 2;
/** A wait shorter than this is not worth a row. */
const WAIT_SHOWN_MS = 10_000;
const MUTED = { dark: "#71717a", light: "#a1a1aa" };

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
  const statements = pythonStatementLines(maskStringLiterals(code)).join("\n");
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

// ---- skills ----

const titleCase = (name: string): string =>
  name
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");

/** A skill Prime loaded, and what its SKILL.md frontmatter says about how bb should show a call to it (`metadata: bb-row`, `bb-*-arg`). */
export interface SkillInfo {
  name: string;
  row?: SkillRow;
  /** The name of the argument that carries the query, url or path; the first argument when absent. */
  queryArg?: string;
  urlArg?: string;
  pathArg?: string;
}
export type SkillRow = "web-search" | "web-fetch" | "image-view" | "file-read";

interface CallArgs {
  positional: string[];
  named: Map<string, string>;
}
/** The arguments of the call whose `(` is at `open`: their source text, positional and by name. */
function callArgs(code: string, masked: string, open: number): CallArgs {
  const parts: string[] = [];
  let depth = 0,
    start = open;
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) {
        parts.push(code.slice(start, i));
        break;
      }
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(code.slice(start, i));
      start = i + 1;
    }
  }
  const args: CallArgs = { positional: [], named: new Map() };
  for (const part of parts) {
    const text = part.trim();
    if (!text) continue;
    const named = /^(\w+)\s*=(?!=)\s*([\s\S]*)$/.exec(text);
    if (named) args.named.set(named[1]!, named[2]!.trim());
    else args.positional.push(text);
  }
  return args;
}
/** A string literal's text, or the expression as written. */
function argValue(text: string): string {
  const literal = /^[rRbBuUfF]?(?:"""([\s\S]*)"""|'''([\s\S]*)'''|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')$/.exec(
    text,
  );
  return (literal?.[1] ?? literal?.[2] ?? literal?.[3] ?? literal?.[4] ?? text).trim();
}

/** The skill a cell calls first (`<module>(...)` or `<module>.<fn>(...)`, awaited or not), by the session's own skill list, with its arguments. */
export function skillCall(
  code: string,
  skills: SkillInfo[] | undefined,
): { skill: SkillInfo; title: string; argument?: string; args: CallArgs } | undefined {
  if (!skills?.length) return undefined;
  const modules = new Map(skills.map((skill) => [skill.name.replace(/-/g, "_"), skill]));
  const masked = maskStringLiterals(code);
  for (const m of masked.matchAll(/(?:^|[^\w.])(\w+)(?:\.\w+)*\s*\(/gm)) {
    const skill = modules.get(m[1]!);
    if (!skill) continue;
    const args = callArgs(code, masked, m.index! + m[0].length);
    const first = args.positional[0] ?? [...args.named.values()][0];
    return { skill, title: titleCase(skill.name), args, ...(first ? { argument: argValue(first) } : {}) };
  }
  return undefined;
}

/** The value of the argument a skill names for its row (by keyword, else the first positional), as text. */
function rowArgument(call: NonNullable<ReturnType<typeof skillCall>>, name: string | undefined): string | undefined {
  const text = (name ? call.args.named.get(name) : undefined) ?? call.args.positional[0];
  return text ? argValue(text) : undefined;
}

/** What bb's own helpers give these item kinds (the SDK's runtime is not importable here: this file is also in the app bundle). */
const nativePresentation = (
  pending: string,
  completed: string,
  glyph: string,
  text: string,
): ThreadEventItemPresentation => ({ label: { pending, completed }, icon: { glyph }, title: title([text]) });
const webSearchPresentation = (query: string) =>
  nativePresentation("Searching the web", "Searched the web", "Globe", query);
const webFetchPresentation = (url: string) => nativePresentation("Fetching page", "Fetched page", "Browser", url);
const fileReadPresentation = (path: string) =>
  nativePresentation("Reading file", "Read file", "FileText", path.split(/[\\/]/).pop() ?? path);
const imageViewPresentation = (path: string): ThreadEventItemPresentation => ({
  label: { pending: "Viewing image", completed: "Viewed image" },
  icon: { glyph: "Image" },
  title: path.split(/[\\/]/).pop() ?? path,
});

/** The native bb item for a call to a skill that declares a row kind; `undefined` when it declares none or its argument is not in the call. */
export function skillRow(
  call: NonNullable<ReturnType<typeof skillCall>>,
): { item: DeltaItemShape; presentation: ThreadEventItemPresentation } | undefined {
  const { skill } = call;
  if (skill.row === "web-search") {
    const query = rowArgument(call, skill.queryArg);
    return query
      ? { item: { type: "webSearch", queries: [query] }, presentation: webSearchPresentation(query) }
      : undefined;
  }
  if (skill.row === "web-fetch") {
    const url = rowArgument(call, skill.urlArg);
    return url
      ? { item: { type: "webFetch", url, pattern: null }, presentation: webFetchPresentation(url) }
      : undefined;
  }
  if (skill.row === "file-read") {
    const path = rowArgument(call, skill.pathArg);
    return path ? { item: { type: "fileRead", path }, presentation: fileReadPresentation(path) } : undefined;
  }
  if (skill.row === "image-view") {
    const path = rowArgument(call, skill.pathArg);
    return path ? { item: { type: "imageView", path }, presentation: imageViewPresentation(path) } : undefined;
  }
  return undefined;
}

/** Valid JSON text laid out with indentation; the tokens, numbers included, are copied as they are. */
function indentJson(source: string): string {
  let out = "",
    depth = 0,
    inString = false;
  const pad = () => "\n" + "  ".repeat(depth);
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += source[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "{" || ch === "[") {
      const close = ch === "{" ? "}" : "]";
      const next = source.slice(i + 1).trimStart()[0];
      if (next === close) {
        out += ch + close;
        i = source.indexOf(close, i + 1);
      } else {
        depth++;
        out += ch + pad();
      }
    } else if (ch === "}" || ch === "]") {
      depth--;
      out += pad() + ch;
    } else if (ch === ",") out += "," + pad();
    else if (ch === ":") out += ": ";
    else if (!/\s/.test(ch)) out += ch;
  }
  return out;
}

const isJson = (value: string): boolean => {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
};

/** A dict or list result (JSON, or a Python literal: `{'a': True}`) re-indented; its numbers and strings are never re-written. Anything else stays as it is. */
export function prettyResult(text: string): string {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return text;
  if (isJson(t)) return indentJson(t);
  const literal = t.replace(
    /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\b(True|False|None)\b|\(|\)/g,
    (all, single, double, word) =>
      single !== undefined
        ? JSON.stringify(single.replace(/\\'/g, "'"))
        : double !== undefined
          ? all
          : word === "True"
            ? "true"
            : word === "False"
              ? "false"
              : word === "None"
                ? "null"
                : all === "("
                  ? "["
                  : "]",
  );
  return isJson(literal) ? indentJson(literal) : text;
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
  const tidy = tidyOutput(sections.join("\n"));
  return tidy ? bounded(tidy) : input.details ? "no output" : "";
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

/** The messages a cell sent, as the receipts the kernel attached to it say: who got what, and whether it was delivered or waits. */
function sentMessages(sent: SentAgentMessage[]): { to: string; text: string; role?: string; delivered: boolean }[] {
  return sent.flatMap((s) => {
    const r = parseSentAgentMessage(s);
    return r
      ? [
          {
            to: s.receiverRole === "parent" ? "parent" : r.counterpart,
            text: r.message,
            ...(s.receiverRole ? { role: s.receiverRole } : {}),
            delivered: r.delivered,
          },
        ]
      : [];
  });
}

/** Every statement of the cell is an import or an `attach_image(...)` call: the image row that follows shows it, the cell says nothing more. */
function onlyAttach(code: string): boolean {
  const statements = pythonStatementLines(maskStringLiterals(code))
    .map((line) => line.trim())
    .filter((l) => l && !/^[)\]}]/.test(l));
  return (
    statements.some((l) => /attach_image\s*\(/.test(l)) &&
    statements.every((l) => /^(?:from\s+\S+\s+import\b|import\s|(?:\w+\s*=\s*)?(?:await\s+)?attach_image\s*\()/.test(l))
  );
}

/** Every top-level statement of the cell is an import, plumbing, a print or the record call: nothing else happens in it. */
function onlyRecord(code: string): boolean {
  const lines = pythonStatementLines(maskStringLiterals(code)).filter((l) => l.trim() && !/^[\s)\]}]/.test(l));
  return lines.every(
    (l) =>
      /^(?:from\s+\S+\s+import\b|import\s|print\s*\()/.test(l.trim()) ||
      isPlumbingStatement(l) ||
      recordKind(l) !== undefined,
  );
}

/** Every statement of the cell is an import or plumbing (end the turn, read the inbox, sleep, poll a handle): the cell does nothing of its own. */
export function onlyPlumbing(code: string): boolean {
  const statements = pythonStatementLines(maskStringLiterals(code))
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    statements.length > 0 &&
    statements.every((line) => /^(?:from\s+\S+\s+import\b|import\s)/.test(line) || isPlumbingStatement(line))
  );
}

/** Lines the kernel prints for plumbing, which the owner has no use for. */
const NOISE = [
  /^\{'endedTurn': True\}$/,
  /^<coroutine object .*>$/,
  /^.*RuntimeWarning: coroutine .* was never awaited$/,
  /^\s*(?:sys:1: )?RuntimeWarning: Enable tracemalloc.*$/,
];
const BACKGROUNDED = /The cell outlived this call's[\s\S]*?(?:unsnapshotted state\.|$)/;
/** The output without plumbing noise; the long "auto-backgrounded" instructions to the model become one line. */
export function tidyOutput(output: string): string {
  return output
    .replace(BACKGROUNDED, "Moved to background \u2014 still running")
    .split("\n")
    .filter((line) => !NOISE.some((re) => re.test(line.trim())))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Every statement of the cell is an import, a print or a `refine.run(...)` call: the refinement's outcome shows as its own row, the call that asks for it is plumbing. */
function onlyRefine(code: string): boolean {
  const statements = pythonStatementLines(maskStringLiterals(code))
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    statements.some((line) => /refine\.run\s*\(/.test(line)) &&
    statements.every((line) =>
      /^(?:from\s+\S+\s+import\b|import\s|print\s*\(|(?:\w+\s*=\s*)?(?:await\s+)?refine\.run\s*\()/.test(line),
    )
  );
}

function agentMessageTitle(code: string, sent: SentAgentMessage[]): string | undefined {
  const receipts = sentMessages(sent);
  if (receipts.length)
    return title(["\u00b7", receipts[0]!.text].join(" ") === "" ? [] : [`${SEP.trim()} ${receipts[0]!.text}`]);
  const target =
    /receiver_name\s*=\s*(["'])([^"'\n]+)\1/.exec(code)?.[2] ??
    /receiver_role\s*=\s*(["'])([^"'\n]+)\1/.exec(code)?.[2];
  return target ? title([target]) : undefined;
}

/** How many `rlm.spawn(...)` calls the cell makes and the literal names it gives them. */
function spawnedNames(code: string): { calls: number; names: string[] } {
  const calls = (maskStringLiterals(code).match(/(?:^|[^\w.])rlm\.spawn\s*\(/gm) ?? []).length;
  const names = [...code.matchAll(/name\s*=\s*(["'])([^"'\n]+)\1/g)].map((m) => m[2]!);
  return { calls, names };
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
  const failed = cellFailed(input);
  const summary = pythonSummary(input, background);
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
  const sent = !failed && kind === "agentMessage" ? sentMessages(d.sentAgentMessages ?? []) : [];
  const error = errorSummary(input);
  const item: DeltaItemShape = {
    type: "tool",
    tool: "python_repl",
    args: { code: input.code },
    ...(output ? { result: output } : {}),
    ...(error === undefined ? {} : { error }),
    ...(d.durationMs === undefined ? {} : { durationMs: d.durationMs }),
  };
  const names = [...new Set(sent.map((m) => m.to))].join(", ");
  // A successful spawn shows as the subagent's own card; a cell that starts several says so once, with the names.
  const spawned = !failed && kind === "spawn" ? spawnedNames(input.code) : undefined;
  // A cell that only waits or polls says so in a word, and a short one says nothing at all.
  const waiting = kind === "python" && !failed && onlyPlumbing(input.code);
  const waited = waiting && d.durationMs !== undefined ? d.durationMs : undefined;
  const settled = !failed && input.details !== undefined ? recordKind(input.code) : undefined;
  const record: RecordView | undefined =
    settled && onlyRecord(input.code)
      ? recordView(settled, input.code, [d.result, d.stdout, input.text].filter(Boolean).join("\n"))
      : undefined;
  const skill =
    kind === "python" && !failed && !record && !waiting && !onlyAttach(input.code)
      ? skillCall(input.code, input.skills)
      : undefined;
  const native = skill ? skillRow(skill) : undefined;
  if (native) return { kind, item: native.item, presentation: native.presentation, output };
  if (skill && output) (item as { result?: string }).result = prettyResult(output);
  const presentation: ThreadEventItemPresentation = {
    label: failed
      ? label(pending, "Failed")
      : sent.length
        ? label(pending, `To ${names}`)
        : waiting
          ? label("Waiting", "Waited")
          : spawned && spawned.calls > 1
            ? label("Starting subagents", `Started ${spawned.calls} subagents`)
            : skill
              ? label(skill.title, skill.title)
              : label(pending, completed),
    ...(sent.some((m) => !m.delivered)
      ? {
          badge: {
            glyph: "Clock",
            hint: "The recipient is busy; it reads this when it can",
            label: "waiting",
            tone: "neutral" as const,
          },
        }
      : {}),
    icon: { glyph: waiting ? "Clock" : skill ? "Wrench" : glyph },
    ...(skill
      ? skill.argument
        ? { title: title([`\u00b7 ${skill.argument}`]) }
        : {}
      : waiting
        ? { tint: MUTED }
        : spawned && spawned.calls > 1
          ? {
              title: `\u00b7 ${spawned.names.slice(0, 3).join(", ")}${spawned.names.length > 3 ? ` +${spawned.names.length - 3}` : ""}`,
            }
          : (specific ?? summary)
            ? { title: specific ?? summary }
            : {}),
    ...(waited !== undefined && waited < WAIT_SHOWN_MS ? { suppress: true } : {}),
    ...(spawned && spawned.calls === 1 ? { suppress: true } : {}),
    ...(!failed && input.details && onlyAttach(input.code) ? { suppress: true } : {}),
    ...(error === undefined
      ? sent.length
        ? { detail: `${SENT_PREFIX}${JSON.stringify(sent)}` }
        : {}
      : { detail: error.slice(0, 280) }),
    ...((kind === "edit" && onlyEdits(input.code)) || (!failed && onlyRefine(input.code)) ? { suppress: true } : {}),
  };
  if (record) {
    const shown = record.output ?? output;
    const { result: _raw, ...rest } = item as typeof item & { result?: string };
    return {
      kind,
      item: shown ? { ...rest, result: shown } : rest,
      presentation: {
        ...presentation,
        label: label(...record.label),
        icon: { glyph: record.glyph },
        ...(record.title ? { title: record.title } : {}),
        ...(record.muted ? { tint: MUTED } : {}),
      },
      output: shown,
    };
  }
  return { kind, item, presentation, output };
}
