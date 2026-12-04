// Port of prime's code preview (pa-tui code_preview/{bash,python,cell}.rs; originally TypeScript):
// the one-line description of a bash command or a python cell that the TUI's cell card shows.

const DESCRIPTOR_MAX_WIDTH = 64;

export type CodePreviewLanguage = "bash" | "python";
export interface CodePreview {
  language: CodePreviewLanguage;
  text: string;
}
const bashPreview = (text: string): CodePreview => ({ language: "bash", text });
const pythonPreview = (text: string): CodePreview => ({ language: "python", text });

/** A `%%bash` cell magic (after leading blank lines) and the body that follows it. */
export function parseIpythonBashCell(code: string): { body: string } | undefined {
  const match = /^(?:[ \t]*\r?\n)*[ \t]*%%bash\b[^\r\n]*(?:\r?\n|$)/.exec(code);
  return match ? { body: code.slice(match[0].length) } : undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

function truncateDescriptor(text: string): string {
  if (text.length <= DESCRIPTOR_MAX_WIDTH) return text;
  return `${text.slice(0, DESCRIPTOR_MAX_WIDTH - 1).trimEnd()}\u2026`;
}

/** Mask secrets, blobs, and oversized strings before display. */
export function redactNoise(text: string): string {
  return text
    .replace(/[A-Za-z0-9+/]{80,}={0,2}/g, "<blob>")
    .replace(/\b((?=\w*(?:token|key|secret|password))[A-Za-z_]\w*)\s*=\s*(["'])[^"']*\2/g, "$1=<redacted>")
    .replace(/\b((?=\w*(?:token|key|secret|password))[A-Za-z_]\w*)\s*=\s*(?!<redacted>)(?!["'])\S+/gi, "$1=<redacted>")
    .replace(/\b(authorization:\s*(?:bearer\s+)?)[^\s"']+/gi, "$1<redacted>")
    .replace(/(["'])sk-[^"']+\1/g, "$1<redacted>$1")
    .replace(/(["']).{160,}\1/g, "$1\u2026$1");
}

export function descriptor(text: string): string {
  return truncateDescriptor(collapseWhitespace(redactNoise(text)).trim());
}

/** Strip a leading `!` magic and a leading `cd x &&` chain segment. */
function stripBashPrefix(line: string): string {
  return line
    .replace(/^\s*!/, "")
    .trim()
    .replace(/^\s*cd\s+([^&;|]+)(?:&&|;)\s*/, "")
    .trim();
}

const isCommentLine = (line: string): boolean => /^\s*#/.test(line);

function isSkippableBashLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    isCommentLine(trimmed) ||
    /^\s*set\s+[-+][A-Za-z]*(?:\s+[-+]?\w+)*(?:\s+pipefail)?\s*$/.test(trimmed) ||
    /^(?:export\s+\w+=|source\s+\S+|\.\s+\S+)/.test(trimmed)
  );
}

function shellWords(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

const pathTail = (path: string): string => path.replace(/^\.\//, "");

function simplifyRunnerCommand(line: string): string | undefined {
  const words = shellWords(line);
  const joined = words.join(" ");
  const vitestIndex = words.findIndex((w) => /(?:^|\/)vitest\/dist\/cli\.js$/.test(w));
  if (words[0] === "npx" && words[1] === "tsx" && vitestIndex >= 2)
    return `vitest ${words.slice(vitestIndex + 1).join(" ")}`.trim();
  if (words[0] === "npm") {
    const prefixIndex = words.indexOf("--prefix");
    const cwd = prefixIndex >= 0 ? words[prefixIndex + 1] : undefined;
    const runIndex = words.indexOf("run");
    const next = runIndex >= 0 ? words[runIndex + 1] : undefined;
    if (next !== undefined) {
      const command = `npm ${next} ${words.slice(runIndex + 2).join(" ")}`.trim();
      return cwd ? `${command} (${pathTail(cwd)})` : command;
    }
  }
  if (words[0] === "pnpm") {
    const cwdIndex = words.findIndex((w) => w === "-C" || w === "--dir");
    const cwd = cwdIndex >= 0 ? words[cwdIndex + 1] : undefined;
    if (cwdIndex >= 0 && cwd !== undefined) {
      const rest = words.filter((_, i) => i !== cwdIndex && i !== cwdIndex + 1);
      return `${rest.join(" ")} (${pathTail(cwd)})`;
    }
    return undefined;
  }
  if (words[0] === "uv" && words[1] === "run") {
    const pytestIndex = words.indexOf("pytest");
    if (pytestIndex >= 0) return `pytest ${words.slice(pytestIndex + 1).join(" ")}`.trim();
  }
  if ((words[0] === "python" || words[0] === "python3") && words[1] === "-m" && words[2] === "pytest")
    return `pytest ${words.slice(3).join(" ")}`.trim();
  if (joined.includes("node_modules/.bin/")) return joined.replace(/\S*node_modules\/\.bin\//g, "");
  return undefined;
}

function simplifyMutationCommand(line: string): string | undefined {
  const words = shellWords(line);
  const first = words[0];
  if (first === undefined) return undefined;
  if (first === "cat" && words[1] === ">" && words.length > 2) return `write ${pathTail(words[2]!)}`;
  if (first === "tee") {
    const last = words[words.length - 1]!;
    return `${words.includes("-a") ? "append" : "write"} ${pathTail(last)}`;
  }
  if (first === "apply_patch") return "apply patch";
  if (["rm", "mv", "cp", "git", "npm"].includes(first)) return line;
  if ((first === "sed" && words.some((w) => w.startsWith("-i"))) || (first === "perl" && words.includes("-pi")))
    return line;
  return undefined;
}

function simplifyBashCommandLine(line: string): string {
  return simplifyRunnerCommand(line) ?? simplifyMutationCommand(line) ?? line;
}

function splitCommandChain(line: string): string[] {
  return line
    .split(/\s*(?:&&|;)\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

function heredocBody(lines: string[], startIndex: number, delimiter: string): string | undefined {
  const body: string[] = [];
  for (const line of lines.slice(startIndex + 1)) {
    if (line.trim() === delimiter) return body.join("\n");
    body.push(line);
  }
  return body.length === 0 ? undefined : body.join("\n");
}

function previewHeredoc(lines: string[]): CodePreview | undefined {
  let fallback: CodePreview | undefined;
  for (const [i, raw] of lines.entries()) {
    const line = stripBashPrefix(raw);
    if (isSkippableBashLine(line)) continue;
    const delimiter = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line)?.[1];
    if (delimiter === undefined) continue;
    const body = heredocBody(lines, i, delimiter);
    if (body === undefined) continue;
    if (/\b(?:uv\s+run\s+)?python3?\b/.test(line)) {
      const preview = previewPythonCode(body);
      if (preview.text) return preview;
      continue;
    }
    if (/(?<![\w.])(?:bash|sh)\b/.test(line)) {
      const preview = previewBashCommand(body);
      return preview.text ? preview : bashPreview(descriptor(body));
    }
    if (/\bnode\b/.test(line)) return bashPreview(`node: ${descriptor(body)}`);
    const target = /\b(?:cat|tee)\b.*(?:>|\s)(\S+)\s*<<-?/.exec(line)?.[1];
    if (target !== undefined) return bashPreview(`${line.includes("tee -a") ? "append" : "write"} ${pathTail(target)}`);
    if (/\bapply_patch\b/.test(line)) return bashPreview("apply patch");
    fallback = bashPreview(descriptor(body));
  }
  return fallback;
}

function bashLineScore(line: string, index: number): number {
  const simplified = simplifyBashCommandLine(line);
  const words = shellWords(line);
  let score = 30;
  if (simplified !== line) score += 40;
  if (["rm", "mv", "cp", "git", "npm", "pnpm", "pytest", "vitest"].includes(words[0] ?? "")) score += 20;
  if (/\b(?:rm|mv|cp|git\s+(?:add|commit)|npm\s+install|sed\s+-i|perl\s+-pi|tee|cat\s*>|apply_patch)\b/.test(line))
    score += 40;
  return score + index;
}

/** Pick the highest-signal line of a bash command as its preview. */
export function previewBashCommand(command: string): CodePreview {
  const lines = command.split("\n");
  const heredoc = previewHeredoc(lines);
  if (heredoc?.text) return { language: heredoc.language, text: descriptor(heredoc.text) };
  let best: { text: string; score: number } | undefined;
  let index = 0;
  for (const rawLine of lines)
    for (const rawPart of splitCommandChain(rawLine)) {
      const commandLine = stripBashPrefix(rawPart.trim());
      if (!commandLine || isSkippableBashLine(commandLine)) continue;
      const score = bashLineScore(commandLine, index);
      if (!best || score > best.score) best = { text: simplifyBashCommandLine(commandLine), score };
      index++;
    }
  return bashPreview(best ? descriptor(best.text) : "");
}

// ---- python ----

/** A statement that only moves the agent along (end the turn, read the inbox, sleep, poll a handle): never what a cell is about. */
export function isPlumbingStatement(line: string): boolean {
  const t = line.trim();
  return (
    /^(?:await\s+)?rlm\.end_turn\s*\(\s*\)$/.test(t) ||
    /^(?:\w+\s*=\s*)?(?:await\s+)?rlm\.inbox\.(?:read|count)\s*\(/.test(t) ||
    /^(?:await\s+)?asyncio\.sleep\s*\(/.test(t) ||
    /^print\s*\(\s*\w+(?:\.\w+)*\.(?:poll|tail|output|running|handle|done|status)\b/.test(t)
  );
}

function isSkippablePythonLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || isCommentLine(trimmed) || /^\s*(?:import\s+\S|from\s+\S+\s+import\s+)/.test(trimmed);
}

const pythonIndent = (line: string): number => /^\s*/.exec(line)![0].length;
const pythonCallPattern = (inner: string): boolean => /^\s*(?:await\s+)?[A-Za-z_][A-Za-z0-9_.]*\s*\(/.test(inner);
const pythonLowSignalCallPattern = (inner: string): boolean =>
  /^\s*(?:await\s+)?(?:print|len|str|repr|int|float|list|dict|set|tuple)\s*\(/.test(inner);
const BLOCK_HEAD = /^\s*(?:if|elif|else|for|while|with|try|except|finally)\b.*:\s*$/;
const DEF_HEAD = /^\s*(?:async\s+def|def|class)\s+/;

function pythonPrintInnerCall(line: string): string | undefined {
  const inner = /^print\((.*)\)$/.exec(line.trim())?.[1]?.trim();
  return inner !== undefined && pythonCallPattern(inner) ? inner : undefined;
}

function pythonPathVars(lines: string[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (const line of lines) {
    const m =
      /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:Path|pathlib\.Path)\((["'])([^"']+)\2\)/.exec(line) ??
      /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(["'])([^"']+)\2/.exec(line);
    if (m && m[3]!.includes("/")) vars.set(m[1]!, m[3]!);
  }
  return vars;
}

const FILE_OPERATION_ACTIONS: Record<string, string> = {
  write_text: "write",
  write_bytes: "write",
  read_text: "read",
  read_bytes: "read",
  mkdir: "mkdir",
  unlink: "delete",
  rename: "rename",
  replace: "replace",
  touch: "touch",
};

function pythonFileOperation(line: string, paths: Map<string, string>): string | undefined {
  const m =
    /^(?:await\s+)?([A-Za-z_][A-Za-z0-9_]*)\.(write_text|write_bytes|read_text|read_bytes|mkdir|unlink|rename|replace|touch)\s*\(/.exec(
      line.trim(),
    );
  if (!m) return undefined;
  const path = paths.get(m[1]!);
  return path === undefined ? undefined : `${FILE_OPERATION_ACTIONS[m[2]!]} ${pathTail(path)}`;
}

function pythonSubprocessCommand(line: string): string | undefined {
  const trimmed = line.trim();
  const quoted = /subprocess\.(?:run|check_call|check_output|Popen)\(\s*(["`])([^"`]+)\1/.exec(trimmed);
  if (quoted) return simplifyBashCommandLine(quoted[2]!);
  const list = /subprocess\.(?:run|check_call|check_output|Popen)\(\s*\[([^\]]+)\]/.exec(trimmed);
  if (list) {
    const words = [...list[1]!.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!);
    return simplifyBashCommandLine(words.join(" "));
  }
  return undefined;
}

function simplifyPythonPreviewLine(line: string, paths: Map<string, string>): string {
  return pythonFileOperation(line, paths) ?? pythonSubprocessCommand(line) ?? pythonPrintInnerCall(line) ?? line.trim();
}

function firstPythonChildLine(lines: string[], parentIndex: number): number | undefined {
  const parentIndent = pythonIndent(lines[parentIndex] ?? "");
  for (let i = parentIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isSkippablePythonLine(line) || /^\s*@/.test(line.trim())) continue;
    if (pythonIndent(line) <= parentIndent) return undefined;
    return i;
  }
  return undefined;
}

function pythonPreviewLine(lines: string[], index: number, paths: Map<string, string>): string {
  const line = lines[index] ?? "";
  if (index > 0 && DEF_HEAD.test(line)) {
    const previous = lines[index - 1] ?? "";
    if (/^\s*@/.test(previous.trim())) return `${previous.trim()} ${line.trim()}`;
  }
  if (BLOCK_HEAD.test(line)) {
    const childIndex = firstPythonChildLine(lines, index);
    if (childIndex !== undefined) {
      const head = line.trim().replace(/:\s*$/, ":");
      return `${head} ${simplifyPythonPreviewLine(lines[childIndex] ?? "", paths)}`;
    }
  }
  return simplifyPythonPreviewLine(line, paths);
}

function pythonLineScore(lines: string[], index: number, paths: Map<string, string>): number {
  const line = lines[index] ?? "";
  const trimmed = line.trim();
  if (
    isPlumbingStatement(line) ||
    isSkippablePythonLine(line) ||
    /^\s*@/.test(trimmed) ||
    /^[)\]},;\s]+(?:#.*)?$/.test(trimmed)
  )
    return -1;
  if (pythonFileOperation(line, paths) !== undefined) return 95;
  if (pythonSubprocessCommand(line) !== undefined) return 90;
  if (/^\s*if\s+__name__\s*==\s*['"]__main__['"]\s*:/.test(line)) return 70;
  if (
    /^\s*(?:await\s+)?[A-Za-z_][A-Za-z0-9_.]*\.(?:write_text|write_bytes|mkdir|unlink|rename|replace|touch|append|extend|update|add|remove|discard|close|commit|execute|run)\s*\(/.test(
      line,
    )
  )
    return 80;
  if (BLOCK_HEAD.test(line)) {
    const childIndex = firstPythonChildLine(lines, index);
    return childIndex === undefined ? 20 : Math.max(pythonLineScore(lines, childIndex, paths) - 5, 20);
  }
  if (DEF_HEAD.test(line)) return 50;
  if (
    /^\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*:\s*[^=]+)?\s*=\s*(?:await\s+)?(?:Path|pathlib\.Path|json\.loads|json\.dumps|str|int|float|list|dict|set|tuple)\s*\(/.test(
      line,
    )
  )
    return 25;
  const printInnerCall = pythonPrintInnerCall(line);
  if (printInnerCall !== undefined && !pythonLowSignalCallPattern(printInnerCall)) return 55;
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*:\s*[^=]+)?\s*=\s*(?:await\s+)?[A-Za-z_][A-Za-z0-9_.]*\s*\(/.test(line))
    return 60;
  const matchesCall = pythonCallPattern(line);
  if (matchesCall && !pythonLowSignalCallPattern(line)) return 65;
  if (matchesCall) return 15;
  return 30;
}

function pythonPreviewIndex(lines: string[], index: number): number {
  if (!BLOCK_HEAD.test(lines[index] ?? "")) return index;
  const childIndex = firstPythonChildLine(lines, index);
  return childIndex === undefined ? index : pythonPreviewIndex(lines, childIndex);
}

interface PythonStringScan {
  value: string;
  end: number;
  closed: boolean;
  /** Saw a cooked escape whose value is not computed here. */
  unsupportedEscape: boolean;
}

const COOKED_ESCAPES: Record<string, string> = { '"': '"', "'": "'", "\\": "\\", n: "\n", r: "\r", t: "\t" };

/** Walk a python string-literal body from just after the opening delimiter, following python's escape rules. */
function scanPythonStringLiteral(code: string, start: number, quote: string, raw: boolean): PythonStringScan {
  let value = "";
  let i = start;
  let unsupportedEscape = false;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\\" && i + 1 < code.length) {
      const next = code[i + 1]!;
      if (raw) value += "\\" + next;
      else {
        if (/[xuUNabfv0-7]/.test(next)) unsupportedEscape = true;
        if (next === "\n") {
          // backslash-newline is a line continuation
        } else if (next in COOKED_ESCAPES) value += COOKED_ESCAPES[next];
        else value += "\\" + next;
      }
      i += 2;
      continue;
    }
    if (code.startsWith(quote, i)) return { value, end: i + quote.length, closed: true, unsupportedEscape };
    if (quote.length === 1 && ch === "\n") break;
    value += ch;
    i++;
  }
  return { value, end: i, closed: false, unsupportedEscape };
}

/** The cell's lines with multiline-string continuations masked, so each statement stays on its source line. */
export function pythonStatementLines(code: string): string[] {
  const lines = code.split("\n");
  let line = 0;
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "#") {
      const nl = code.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      const scan = scanPythonStringLiteral(code, i + quote.length, quote, true);
      const startLine = line;
      for (let end = i; end < scan.end; end++)
        if (code[end] === "\n") {
          line++;
          while (lines.length <= line) lines.push("");
          lines[line] = "";
        }
      if (scan.closed && line > startLine) {
        const column = scan.end - (code.lastIndexOf("\n", scan.end - 1) + 1);
        const restEnd = code.indexOf("\n", scan.end);
        while (lines.length <= line) lines.push("");
        lines[line] = " ".repeat(column) + code.slice(scan.end, restEnd < 0 ? code.length : restEnd);
      }
      i = scan.end;
      continue;
    }
    if (ch === "\n") line++;
    i++;
  }
  return lines;
}

/** The code with every string literal's body blanked (quotes and line breaks stay): what is left are the calls the cell really makes. */
export function maskStringLiterals(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "#") {
      const nl = code.indexOf("\n", i);
      const end = nl < 0 ? code.length : nl;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      const prefix = code[i - 1];
      const scan = scanPythonStringLiteral(code, i + quote.length, quote, prefix === "r" || prefix === "R");
      const bodyEnd = scan.closed ? scan.end - quote.length : scan.end;
      out += quote + code.slice(i + quote.length, bodyEnd).replace(/[^\n]/g, " ") + (scan.closed ? quote : "");
      i = scan.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** The value of a whole python string literal (any quoting, prefix r allowed), or undefined when the text is anything else. */
export function pythonStringLiteral(text: string): string | undefined {
  const m = /^([rR]?)("""|'''|"|')/.exec(text.trim());
  if (!m) return undefined;
  const body = text.trim();
  const quote = m[2]!;
  const scan = scanPythonStringLiteral(body, m[0].length, quote, m[1] !== "");
  return scan.closed && !scan.unsupportedEscape && scan.end === body.length ? scan.value : undefined;
}

/** The literal first argument of a `bash("...")` call at the start of `code`; undefined for non-literal arguments. */
export function extractBashSkillCommand(code: string): string | undefined {
  const m = /\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?(?:await\s+)?(?:rlm\.)?bash\s*\(\s*[rR]?("""|'''|"|')/.exec(code);
  if (!m) return undefined;
  const quote = m[1]!;
  const start = m.index + m[0].length;
  const prefixChar = code[start - quote.length - 1];
  const raw = prefixChar === "r" || prefixChar === "R";
  const scan = scanPythonStringLiteral(code, start, quote, raw);
  if (!scan.closed || scan.unsupportedEscape) return undefined;
  const rest = code.slice(scan.end).trimStart();
  if (!rest.startsWith(",") && !rest.startsWith(")")) return undefined;
  return scan.value;
}

/** Pick the highest-signal line of a python cell as its preview. */
export function previewPythonCode(code: string): CodePreview {
  const rawLines = code.split("\n");
  const lines = pythonStatementLines(code).map((line) => line.replace(/^(\s*);\s*/, "$1"));
  const paths = pythonPathVars(lines);
  let bestIndex: number | undefined;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    const score = pythonLineScore(lines, i, paths);
    if (score > bestScore) {
      bestIndex = i;
      bestScore = score;
    }
  }
  if (bestIndex === undefined || bestScore < 0) {
    // A cell of plumbing only is still named by its first statement (a parked `asyncio.sleep(60)`).
    const plumbing = lines.find((line) => isPlumbingStatement(line));
    return pythonPreview(plumbing ? descriptor(plumbing.trim()) : "");
  }
  const previewIndex = pythonPreviewIndex(lines, bestIndex);
  // Keep the original tail for multiline commands, excluding any preceding string continuation.
  const joined = [lines[previewIndex] ?? "", ...rawLines.slice(previewIndex + 1)].join("\n");
  const bashCommand = extractBashSkillCommand(joined);
  if (bashCommand !== undefined) return previewBashCommand(bashCommand);
  return pythonPreview(descriptor(pythonPreviewLine(lines, previewIndex, paths)));
}

/** Preview an ipython cell: `%%bash` cells preview as bash, the rest as python. */
export function previewIpythonCode(code: string): CodePreview {
  const trimmed = code.trimEnd();
  const cell = parseIpythonBashCell(trimmed);
  return cell ? previewBashCommand(cell.body) : previewPythonCode(trimmed);
}
