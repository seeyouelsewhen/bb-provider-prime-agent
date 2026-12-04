import type { ChildThreadMetadata } from "./state.js";

/** A bb child thread of a Prime thread: `status` is bb's own. */
export interface ChildThreadRow {
  id: string;
  status: string;
  title: string | null;
  prime: ChildThreadMetadata;
}

const REVIVE_EVERY_MS = 10 * 60 * 1000;

/**
 * The child threads to replace with a fresh one: bb shows them in error (its provider process died with them, and bb binds a thread to
 * its process only on a user turn) while the Prime subagent they show is still running. A subagent is replaced at most once in ten minutes,
 * so a thread that fails again is not respawned in a loop.
 */
export function deadChildren(
  children: ChildThreadRow[],
  running: (sessionId: string) => boolean,
  lastRevived: (sessionId: string) => number | undefined,
  now: number,
): ChildThreadRow[] {
  return children.filter(
    (c) =>
      c.status === "error" &&
      running(c.prime.sessionId) &&
      now - (lastRevived(c.prime.sessionId) ?? 0) >= REVIVE_EVERY_MS,
  );
}
