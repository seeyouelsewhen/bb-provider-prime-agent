// Durable bb-thread <-> prime-session claims. providerThreadId is the daemon's durable sessionId.
import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
const claimSchema = z
  .object({
    bbThreadId: z.string(),
    providerThreadId: z.string(),
    sessionFile: z.string(),
    /** Opened on a session another client started: bb's thread lifecycle never aborts, renames, re-models or kills it. */
    adopted: z.boolean().optional(),
    /** The folder of the bb thread when the bridge last attached it: a different one later means bb moved the thread. */
    directory: z.string().optional(),
    /** Hash of the bb instructions the session was last given, so a later change reaches a live worker. */
    instructions: z.string().optional(),
  })
  .strict();
export type PrimeSessionClaim = z.infer<typeof claimSchema>;
export function operationId(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
/** One record per bb thread and one per session, so both directions resolve. */
export class ClaimStore {
  constructor(private directory: string) {}
  private path(prefix: string, id: string): string {
    return join(this.directory, prefix + operationId(id) + ".json");
  }
  async get(thread: string): Promise<PrimeSessionClaim | undefined> {
    return this.read(this.path("thread-", thread));
  }
  async session(providerThreadId: string): Promise<PrimeSessionClaim | undefined> {
    return this.read(this.path("session-", providerThreadId));
  }
  private async read(file: string): Promise<PrimeSessionClaim | undefined> {
    try {
      return claimSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  /** Every claim: the bb threads this provider has opened on any earlier run. */
  async all(): Promise<PrimeSessionClaim[]> {
    const files = await readdir(this.directory).catch(() => [] as string[]);
    const claims = await Promise.all(
      files
        .filter((f) => f.startsWith("thread-") && f.endsWith(".json"))
        .map((f) => this.read(join(this.directory, f)).catch(() => undefined)),
    );
    return claims.filter((c) => c !== undefined);
  }
  /** Writes both records; a thread rebound to another session (a fork replaced it) drops its old session record. */
  async save(claim: PrimeSessionClaim): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const previous = await this.get(claim.bbThreadId);
    if (previous && previous.providerThreadId !== claim.providerThreadId)
      await unlink(this.path("session-", previous.providerThreadId)).catch(() => {});
    for (const target of [this.path("thread-", claim.bbThreadId), this.path("session-", claim.providerThreadId)]) {
      const temp = target + "." + randomUUID();
      const file = await open(temp, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(claim));
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await rename(temp, target);
      } finally {
        await unlink(temp).catch(() => {});
      }
    }
  }
  async delete(thread: string): Promise<void> {
    const claim = await this.get(thread);
    if (!claim) return;
    await Promise.all(
      [unlink(this.path("thread-", thread)), unlink(this.path("session-", claim.providerThreadId))].map((p) =>
        p.catch(() => {}),
      ),
    );
  }
}
