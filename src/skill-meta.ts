// What a skill's SKILL.md frontmatter says about how bb shows a call to it, from its `metadata:` map (the Agent Skills spec's free-form field):
//   metadata:
//     bb-row: web-search          # web-search | web-fetch | image-view | file-read
//     bb-query-arg: query         # bb-url-arg / bb-path-arg for the other kinds
import { open, stat } from "node:fs/promises";
import type { SkillInfo, SkillRow } from "./cell.js";

const ROWS = new Set<string>(["web-search", "web-fetch", "image-view", "file-read"]);
const unquote = (value: string): string => value.replace(/^(["'])(.*)\1$/, "$2").trim();

/** The `metadata` entries of a SKILL.md's frontmatter (one level, plain scalars). */
export function frontmatterMetadata(markdown: string): Map<string, string> {
  const meta = new Map<string, string>();
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return meta;
  let inMeta = false;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    if (/^metadata\s*:\s*$/.test(line)) inMeta = true;
    else if (inMeta && /^\s+\S/.test(line)) {
      const m = /^\s+([\w-]+)\s*:\s*(.*)$/.exec(line);
      if (m) meta.set(m[1]!, unquote(m[2]!.replace(/\s+#.*$/, "")));
    } else if (/^\S/.test(line)) inMeta = false;
  }
  return meta;
}

export function skillInfo(name: string, markdown: string | undefined): SkillInfo {
  const meta = markdown ? frontmatterMetadata(markdown) : new Map<string, string>();
  const row = meta.get("bb-row");
  const arg = (key: string) => meta.get(key) || undefined;
  return {
    name,
    ...(row && ROWS.has(row) ? { row: row as SkillRow } : {}),
    ...(arg("bb-query-arg") ? { queryArg: arg("bb-query-arg")! } : {}),
    ...(arg("bb-url-arg") ? { urlArg: arg("bb-url-arg")! } : {}),
    ...(arg("bb-path-arg") ? { pathArg: arg("bb-path-arg")! } : {}),
  };
}

/** The frontmatter is at the head of the file: only the first 4 KB are read. A file that is not there, not a file or not readable gives a skill with no declaration. */
export async function readSkillInfo(name: string, path: string | undefined): Promise<SkillInfo> {
  if (!path) return { name };
  try {
    if (!(await stat(path)).isFile()) return { name };
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
      return skillInfo(name, buffer.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await file.close();
    }
  } catch {
    return { name };
  }
}
