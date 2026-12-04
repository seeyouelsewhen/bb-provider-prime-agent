// The sessions page's rows as the prime TUI's agents view builds them (pa-tui agents_view_forest build_rows, agents_view_state section_rank): sections Running, Idle, Inactive in that order; within a section the busiest, then the most recent first; subagents nested under their parent; a search is one flat run ranked by relevance.
import type { AppLineageRow } from "../panel-contract.js";
import { parseSearchQuery, scoreSearch } from "./session-search.js";

export type Section = AppLineageRow["status"] | "attention" | "archived";
export const SECTIONS: readonly Section[] = ["attention", "running", "idle", "inactive", "archived"];
export const SECTION_TITLES: Record<Section, string> = {
  attention: "Needs attention",
  running: "Running",
  idle: "Idle",
  inactive: "Inactive",
  archived: "Archived",
};
/** The section a session is listed in: its TUI state, or Archived once it has been stopped. */
const sectionOf = (row: AppLineageRow): Section =>
  row.lifecycle === "archived" ? "archived" : row.attention ? "attention" : row.status;

export interface Node {
  row: AppLineageRow;
  children: Node[];
  /** Every session below this one, and how many of them are running. */
  descendants: number;
  runningDescendants: number;
}

const time = (iso: string | null) => (iso ? Date.parse(iso) || 0 : 0);

/** Section, then (outside Running) a session with a running subagent first, then last activity, then creation, newest first; ties by title, then id. */
function compare(a: Node, b: Node): number {
  const bySection = SECTIONS.indexOf(sectionOf(a.row)) - SECTIONS.indexOf(sectionOf(b.row));
  if (bySection) return bySection;
  if (sectionOf(a.row) !== "running") {
    const busy = Number(b.runningDescendants > 0) - Number(a.runningDescendants > 0);
    if (busy) return busy;
    const activity = time(b.row.lastActivityAt) - time(a.row.lastActivityAt);
    if (activity) return activity;
  }
  return (
    time(b.row.created) - time(a.row.created) ||
    a.row.label.localeCompare(b.row.label) ||
    a.row.sessionId.localeCompare(b.row.sessionId)
  );
}

/** The sessions as a forest: a session nests under its parent when the parent is listed. */
export function buildForest(rows: readonly AppLineageRow[]): Node[] {
  const nodes = new Map(
    rows.map((row) => [row.sessionId, { row, children: [], descendants: 0, runningDescendants: 0 } as Node]),
  );
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const parent = node.row.parentSessionId === null ? undefined : nodes.get(node.row.parentSessionId);
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const tally = (node: Node, seen: Set<Node>): void => {
    seen.add(node);
    for (const child of node.children) {
      if (seen.has(child)) continue;
      tally(child, seen);
      node.descendants += 1 + child.descendants;
      node.runningDescendants += Number(child.row.status === "running") + child.runningDescendants;
    }
  };
  for (const root of roots) tally(root, new Set());
  const order = (list: Node[]) => {
    list.sort(compare);
    for (const node of list) order(node.children);
  };
  order(roots);
  return roots;
}

/** The roots grouped by section, in the TUI's order; a section without sessions is left out. A subagent list shows the running ones first. */
export function sectionsOf(rows: readonly AppLineageRow[]): { section: Section; nodes: Node[] }[] {
  const roots = buildForest(rows);
  return SECTIONS.map((section) => ({ section, nodes: roots.filter((n) => sectionOf(n.row) === section) })).filter(
    (group) => group.nodes.length,
  );
}

/** A node's subagents, the running ones first (the TUI's one group, one order). */
export const subagentsOf = (node: Node): Node[] => [
  ...node.children.filter((c) => c.row.status === "running"),
  ...node.children.filter((c) => c.row.status !== "running"),
];

/** A search is one flat run: the matches by relevance (then activity, then creation), the ancestors of matches below them. */
export function searchResults(rows: readonly AppLineageRow[], query: string): AppLineageRow[] {
  const parsed = parseSearchQuery(query);
  const scored = new Map<AppLineageRow, number>();
  for (const row of rows) {
    const score = scoreSearch({ name: row.label, id: row.sessionId, cwd: row.cwd ?? "" }, parsed);
    if (score !== null) scored.set(row, score);
  }
  const byHandle = new Map(rows.map((r) => [r.sessionId, r]));
  const ancestors = new Set<AppLineageRow>();
  for (const hit of scored.keys())
    for (
      let p = byHandle.get(hit.parentSessionId ?? "");
      p && !scored.has(p) && !ancestors.has(p);
      p = byHandle.get(p.parentSessionId ?? "")
    )
      ancestors.add(p);
  const tiebreak = (a: AppLineageRow, b: AppLineageRow) =>
    time(b.lastActivityAt) - time(a.lastActivityAt) ||
    time(b.created) - time(a.created) ||
    a.label.localeCompare(b.label) ||
    a.sessionId.localeCompare(b.sessionId);
  const hits = [...scored.keys()].sort((a, b) => scored.get(a)! - scored.get(b)! || tiebreak(a, b));
  return [...hits, ...[...ancestors].sort(tiebreak)];
}
