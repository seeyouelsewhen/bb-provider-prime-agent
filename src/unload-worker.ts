// A rewrite fork is a hidden bb thread, and its Prime session keeps a daemon worker loaded until the daemon evicts it. bb's own archive hook lets the
// worker go only when nothing is attached and no turn runs at that moment; the popup's chat can still be attached then. This retries until the worker is idle.
import type { DaemonClient } from "./bridge/daemon-client.js";
import { sessionList } from "./daemon-schemas.js";

/** How long one wait for the daemon to report a change lasts: the bound, not the rhythm. */
export const UNLOAD_WAIT_MS = 2000;
export const UNLOAD_TRIES = 8;

/** Stops the session's worker once it is idle and nobody is attached; the session file stays. Returns whether the worker is gone. Between looks it waits for the daemon's next roster change. */
export async function unloadWorker(
  daemon: Pick<DaemonClient, "request" | "nextFrame">,
  sessionId: string,
  { tries = UNLOAD_TRIES, waitMs = UNLOAD_WAIT_MS }: { tries?: number; waitMs?: number } = {},
): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt)
      await daemon.nextFrame((frame) => frame.type === "roster_update" || frame.type === "session_closed", waitMs);
    const { sessions } = sessionList.parse(await daemon.request({ type: "list" }));
    const row = sessions.find((s) => s.sessionId === sessionId);
    if (!row) return true;
    if (row.attachedClients || row.activity === "working") continue;
    await daemon.request({ type: "kill", activeSessionId: row.activeSessionId });
    return true;
  }
  return false;
}
