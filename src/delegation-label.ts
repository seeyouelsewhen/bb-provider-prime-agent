// How a subagent card reads: its name, a short sentence of its brief, and the durations in words.
const BOILERPLATE = /^(?:you are\b|context:|read\b)/i;
const TITLE_MAX = 60;

/** `name: brief` as the card's label is built (src/bridge/daemon-events.ts childEvent). */
export function splitLabel(label: string): { name: string; brief: string } {
  const at = label.indexOf(": ");
  return at > 0 ? { name: label.slice(0, at), brief: label.slice(at + 2) } : { name: label, brief: "" };
}

/** The first sentence of a brief that says what the work is: not "You are ...", "Context: ..." or "Read ...", at most 60 characters. */
export function briefTitle(brief: string): string {
  const sentences = brief
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
  const pick = sentences.find((s) => !BOILERPLATE.test(s)) ?? sentences[0] ?? "";
  const clean = pick.replace(/[.!?:]+$/, "");
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1).trimEnd()}\u2026` : clean;
}

/** The title of a subagent's bb thread: the subagent's name only (the brief is in the thread). */
export const childThreadTitle = (label: string): string => splitLabel(label).name;
