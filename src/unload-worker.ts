// A rewrite fork is a hidden bb thread, and its Prime session keeps a daemon worker loaded until the daemon evicts it. bb's own archive hook lets the
// worker go only when nothing is attached and no turn runs at that moment; the popup's chat can still be attached then. This retries until the worker is idle.
import type { DaemonClient } from "./bridge/daemon-client.js";
import { sessionList } from "./daemon-schemas.js";

export const UNLOAD_TRIES = 8;
export const UNLOAD_EVERY_MS = 1000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Stops the session's worker once it is idle and nobody is attached; the session file stays. Returns whether the worker is gone. */
export async function unloadWorker(
  daemon: Pick<DaemonClient, "request">,
  sessionId: string,
  { tries = UNLOAD_TRIES, everyMs = UNLOAD_EVERY_MS }: { tries?: number; everyMs?: number } = {},
): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await sleep(everyMs);
    const { sessions } = sessionList.parse(await daemon.request({ type: "list" }));
    const row = sessions.find((s) => s.sessionId === sessionId);
    if (!row) return true;
    if (row.attachedClients || row.activity === "working") continue;
    await daemon.request({ type: "kill", activeSessionId: row.activeSessionId });
    return true;
  }
  return false;
}
