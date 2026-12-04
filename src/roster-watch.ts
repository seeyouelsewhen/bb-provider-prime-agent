// The sessions page and the rail badge show a roster that spans threads and machines, so no thread state carries it: while a window watches it, the server re-reads it and refreshes the watching reads only when it changed.
import { money } from "./ui/format.js";

export async function watchRoster(
  read: () => Promise<unknown>,
  invalidate: () => void,
  signal: AbortSignal,
  intervalMs = 2000,
  /** What the page shows of a read: two reads that differ only in what it does not show (a cent of spend, a second of activity) do not refresh it. */
  shown: (result: unknown) => unknown = (result) => result,
): Promise<void> {
  let last: string | undefined;
  while (!signal.aborted) {
    const current = JSON.stringify(shown(await read().catch(() => null)));
    if (last !== undefined && current !== last) invalidate();
    last = current;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, intervalMs);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

interface Listed {
  sessions?: {
    sessionId: string;
    parentSessionId: string | null;
    status: string;
    lifecycle: string;
    label: string;
    cost: number | null;
    lastActivityAt: string | null;
    attached: boolean;
    threadId: string | null;
    project: unknown;
    heartbeats: { total: number; active: number };
  }[];
  errors?: unknown;
}
/** The roster as the sessions page draws it: spend as the dollars and cents it shows, activity to the minute. */
export const shownRoster = (result: unknown): unknown => {
  const { sessions, errors } = (result ?? {}) as Listed;
  return {
    errors,
    sessions: sessions?.map((s) => [
      s.sessionId,
      s.parentSessionId,
      s.status,
      s.lifecycle,
      s.label,
      s.cost === null ? null : money(s.cost),
      s.lastActivityAt ? Math.floor(Date.parse(s.lastActivityAt) / 60_000) : null,
      s.attached,
      s.threadId,
      s.project,
      s.heartbeats,
    ]),
  };
};
