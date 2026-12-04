import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClaimStore } from "./session-state.js";

const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
const PARALLEL = 4;

/** Whether bb still has the thread: `deleted` for one bb deleted or has never heard of, `unknown` when bb could not be asked. */
export type Presence = "present" | "deleted" | "unknown";

/**
 * Link records of bb threads that no longer exist are removed (the Prime sessions and their files are never touched).
 * Done at most once a day per bb home; the first process to start takes the turn.
 */
export async function sweepClaims(
  dataDir: string,
  claims: ClaimStore,
  presence: (threadId: string) => Promise<Presence>,
  inUse: (threadId: string) => boolean,
  now = Date.now(),
): Promise<number> {
  const marker = join(dataDir, "claims-swept-at");
  const last = Number(await readFile(marker, "utf8").catch(() => "0"));
  if (now - last < SWEEP_EVERY_MS) return 0;
  await writeFile(marker, String(now));
  const queue = (await claims.all()).filter((c) => !inUse(c.bbThreadId));
  let removed = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let claim = queue.shift(); claim; claim = queue.shift()) {
        if ((await presence(claim.bbThreadId)) !== "deleted") continue;
        await claims.delete(claim.bbThreadId);
        removed++;
      }
    }),
  );
  return removed;
}
