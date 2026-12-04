// Which bb thread belongs to which Prime session, so a row on the sessions page opens the thread that already exists instead of spawning another, and a second click while one is being opened joins it.

export class SessionThreads {
  private readonly threadOf = new Map<string, string>();
  private readonly opening = new Map<string, Promise<{ threadId: string; created: boolean }>>();

  get(sessionId: string): string | null {
    return this.threadOf.get(sessionId) ?? null;
  }
  sessionOf(threadId: string): string | null {
    for (const [session, thread] of this.threadOf) if (thread === threadId) return session;
    return null;
  }
  set(sessionId: string, threadId: string): void {
    this.threadOf.set(sessionId, threadId);
  }
  forget(threadId: string): void {
    for (const [session, thread] of this.threadOf) if (thread === threadId) this.threadOf.delete(session);
  }

  /** The thread of the session: the one known (when `exists` still finds it), else the one `spawn` makes. Calls for one session that overlap share one spawn. */
  open(
    sessionId: string,
    exists: (threadId: string) => Promise<boolean>,
    spawn: () => Promise<string>,
  ): Promise<{ threadId: string; created: boolean }> {
    const running = this.opening.get(sessionId);
    if (running) return running;
    const work = (async () => {
      const known = this.get(sessionId);
      if (known && (await exists(known).catch(() => false))) return { threadId: known, created: false };
      this.forget(known ?? "");
      const threadId = await spawn();
      this.set(sessionId, threadId);
      return { threadId, created: true };
    })().finally(() => this.opening.delete(sessionId));
    this.opening.set(sessionId, work);
    return work;
  }
}
