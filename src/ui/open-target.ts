// What a click on a sessions-page row does. One Prime session has at most one bb thread; a subagent is opened through its parent's thread (bb nests the child thread there), never as a thread of its own.
import type { AppLineageRow } from "../panel-contract.js";

export type OpenPlan =
  | { kind: "thread"; row: AppLineageRow; threadId: string; redirected: boolean }
  | { kind: "open"; row: AppLineageRow; redirected: boolean }
  | { kind: "choose"; row: AppLineageRow; redirected: boolean }
  | { kind: "unavailable"; reason: string };

/** The session whose thread opens for this row: its own thread, else (for a subagent) the nearest ancestor's thread, else the top session it belongs to. */
function target(row: AppLineageRow, byId: ReadonlyMap<string, AppLineageRow>): AppLineageRow | null {
  if (row.threadId || !row.isSubagent) return row;
  let top: AppLineageRow | null = null;
  const seen = new Set([row.sessionId]);
  for (
    let at = byId.get(row.parentSessionId ?? "");
    at && !seen.has(at.sessionId);
    at = byId.get(at.parentSessionId ?? "")
  ) {
    seen.add(at.sessionId);
    if (at.threadId) return at;
    top = at;
  }
  return top && !top.isSubagent ? top : null;
}

export function planOpen(row: AppLineageRow, rows: readonly AppLineageRow[]): OpenPlan {
  const to = target(row, new Map(rows.map((r) => [r.sessionId, r])));
  if (!to) return { kind: "unavailable", reason: "The session this subagent belongs to is not listed." };
  const redirected = to !== row;
  if (to.threadId) return { kind: "thread", row: to, threadId: to.threadId, redirected };
  if (!to.sessionFile || !to.cwd) return { kind: "unavailable", reason: "The session has no file or folder to open." };
  // Only the session's own folder being a bb project opens without asking; otherwise the user chooses the project.
  return to.project?.exact ? { kind: "open", row: to, redirected } : { kind: "choose", row: to, redirected };
}

export const folderName = (cwd: string) => cwd.replace(/\/+$/, "").split("/").pop() || cwd;
