// What a sessions-page row can do to its session, and what each does on the wire: the prime TUI's own stop-or-delete rules (agents_view/delete.rs) and rename (rename.rs).
import type { AppLineageRow, SessionAction, SessionActionResult } from "../panel-contract.js";

export interface StopOrDelete {
  action: SessionAction;
  /** The menu entry. */
  label: string;
  /** What the confirm dialog says; null when the action runs at once. */
  confirm: { title: string; body: string; button: string } | null;
  /** Why the action cannot run now, shown instead of running it. */
  unavailable: string | null;
}

/**
 * A subagent stops while it runs and is deleted once it is idle, through its parent's loaded session; a session with a loaded worker is archived (the worker stops, the session stays resumable, an idle one included, never its file); a session without a worker has its file deleted.
 * `runningBelow` is how many of its subagents run.
 */
export function stopOrDelete(row: AppLineageRow, runningBelow = 0): StopOrDelete | null {
  if (row.childId) {
    const parent = row.parentWorkerId;
    const running = row.status === "running";
    const unavailable = parent
      ? null
      : "Its parent session has no loaded worker, which stopping or deleting a subagent goes through.";
    const action: SessionAction = parent
      ? { action: running ? "stopSubagent" : "deleteSubagent", parentActiveSessionId: parent, childId: row.childId }
      : { action: "deleteSubagent", parentActiveSessionId: "", childId: row.childId };
    return running
      ? {
          action,
          label: "Stop subagent",
          unavailable,
          confirm: {
            title: "Stop this subagent?",
            body: `${row.label} stops working. Its parent keeps what it already reported.`,
            button: "Stop subagent",
          },
        }
      : {
          action,
          label: "Delete subagent",
          unavailable,
          confirm: {
            title: "Delete this subagent?",
            body: `${row.label} is removed from its parent. This can't be undone.`,
            button: "Delete subagent",
          },
        };
  }
  if (row.workerId) {
    const busy = row.status === "running" || runningBelow > 0;
    return {
      action: { action: "archive", activeSessionId: row.workerId },
      label: "Archive (stop worker)",
      unavailable: null,
      confirm: busy
        ? {
            title: "Archive this session?",
            body: `Stops the worker${runningBelow ? ` and ${runningBelow} running ${runningBelow === 1 ? "subagent" : "subagents"}` : ""}. The session stays resumable from Archived.`,
            button: "Archive",
          }
        : null,
    };
  }
  if (row.sessionFile)
    return {
      action: { action: "deleteFile", sessionFile: row.sessionFile },
      label: "Delete session file…",
      unavailable: null,
      confirm: {
        title: "Delete this session's file?",
        body: `${row.label} and its transcript are removed from disk. This can't be undone.${row.threadId ? " Its bb thread keeps its history but can no longer resume the session." : ""}`,
        button: "Delete session",
      },
    };
  return null;
}

/** A loaded session renames through `rename`, any other through its file (`rename_saved_session`). */
export function renameAction(row: AppLineageRow, name: string): SessionAction | null {
  return row.workerId || row.sessionFile
    ? { action: "rename", activeSessionId: row.workerId, sessionFile: row.sessionFile ?? "", name }
    : null;
}

/** What to tell the user: what the daemon said, never the button's hope. */
export function outcome(
  action: SessionAction,
  label: string,
  result: SessionActionResult,
): { tone: "success" | "warning"; text: string } {
  const done: Record<SessionAction["action"], string> = {
    archive: `Archived ${label}`,
    stopSubagent: `Stopped ${label}`,
    deleteSubagent: `Deleted ${label}`,
    deleteFile: `Deleted session ${label}`,
    rename: `Renamed to ${label}`,
  };
  const verb: Record<SessionAction["action"], string> = {
    archive: "Archive",
    stopSubagent: "Stop",
    deleteSubagent: "Delete",
    deleteFile: "Delete",
    rename: "Rename",
  };
  return result.ok
    ? { tone: "success", text: done[action.action] }
    : { tone: "warning", text: `${verb[action.action]} did not change anything: ${result.message}` };
}

export const resumeCommand = (row: AppLineageRow) => `prime-agent --resume ${row.sessionId}`;
