// How a skill call the kernel reports (see skill/src/bb/__init__.py) shows in bb: the native row its skill declares, else a generic skill row.
import type { DeltaItemShape, ThreadEventItemPresentation } from "@get-bb/plugin-sdk/provider-bridge";
import { prettyResult } from "./cell.js";
import type { SkillInfo } from "./skill-meta.js";

/** One report from the kernel: a call to a skill's function starts, then ends with a result or an error. */
export interface SkillCallEvent {
  id: string;
  phase: "start" | "end";
  /** The skill's module. */
  skill: string;
  fn: string;
  /** Argument name -> short text. */
  args?: Record<string, string>;
  result?: string;
  error?: string;
  ms?: number;
}

const TITLE_MAX = 160;
const title = (text: string): string => {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}\u2026` : line;
};
const titleCase = (name: string): string =>
  name
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");

/** The skill whose module a report names. */
export const skillOf = (skills: SkillInfo[], module: string): SkillInfo | undefined =>
  skills.find((s) => s.name.replace(/-/g, "_") === module);

/** What bb's own helpers give these item kinds (the SDK's runtime is not importable here). */
const native = (pending: string, completed: string, glyph: string, text: string): ThreadEventItemPresentation => ({
  label: { pending, completed },
  icon: { glyph },
  title: title(text),
});

/** The value of the argument a skill names for its row (by that name, else the first one). */
const argument = (args: Record<string, string>, name: string | undefined): string | undefined =>
  (name ? args[name] : undefined) ?? Object.values(args)[0];

export function skillRowOf(
  skill: SkillInfo | undefined,
  event: SkillCallEvent,
): { item: DeltaItemShape; presentation: ThreadEventItemPresentation } {
  const args = event.args ?? {};
  if (skill?.row === "web-search") {
    const query = argument(args, skill.queryArg);
    if (query)
      return {
        item: { type: "webSearch", queries: [query] },
        presentation: native("Searching the web", "Searched the web", "Globe", query),
      };
  }
  if (skill?.row === "web-fetch") {
    const url = argument(args, skill.urlArg);
    if (url)
      return {
        item: { type: "webFetch", url, pattern: null },
        presentation: native("Fetching page", "Fetched page", "Browser", url),
      };
  }
  if (skill?.row === "file-read") {
    const path = argument(args, skill.pathArg);
    if (path)
      return {
        item: { type: "fileRead", path },
        presentation: native("Reading file", "Read file", "FileText", path.split(/[\\/]/).pop() ?? path),
      };
  }
  if (skill?.row === "image-view") {
    const path = argument(args, skill.pathArg);
    if (path)
      return {
        item: { type: "imageView", path },
        presentation: native("Viewing image", "Viewed image", "Image", path.split(/[\\/]/).pop() ?? path),
      };
  }
  const name = skill?.name ?? event.skill.replace(/_/g, "-");
  const first = Object.values(args)[0];
  return {
    item: { type: "tool", tool: `${event.skill}.${event.fn}`, args },
    presentation: {
      label: { pending: titleCase(name), completed: titleCase(name) },
      icon: { glyph: "Wrench" },
      ...(first ? { title: title(`\u00b7 ${first}`) } : {}),
    },
  };
}

/** The text a closed row shows: a dict or list result re-indented, anything else as it is. */
export const skillResultText = (event: SkillCallEvent): string | undefined =>
  event.error ?? (event.result === undefined ? undefined : prettyResult(event.result));
