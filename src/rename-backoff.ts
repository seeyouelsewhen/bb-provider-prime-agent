/** A session title the daemon will not take is retried with growing pauses (30 s, doubling, up to 10 min), not on every event batch. */
export class RenameBackoff {
  private tries = new Map<string, { title: string; failures: number; notBefore: number }>();
  allowed(thread: string, title: string, now = Date.now()): boolean {
    const t = this.tries.get(thread);
    return t?.title !== title || now >= t.notBefore;
  }
  failed(thread: string, title: string, now = Date.now()): void {
    const t = this.tries.get(thread);
    const failures = t?.title === title ? t.failures + 1 : 1;
    this.tries.set(thread, { title, failures, notBefore: now + Math.min(30_000 * 2 ** (failures - 1), 600_000) });
  }
  succeeded(thread: string): void {
    this.tries.delete(thread);
  }
}
