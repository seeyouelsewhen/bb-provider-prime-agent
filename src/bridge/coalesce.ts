// State slices reach bb as extension.state deltas; bb stores one DB row per delta, so a slice is sent only when its value changed, and a burst of changes becomes one delta of the latest value.
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

type StateDelta = Extract<ThreadDelta, { kind: "extension.state" }>;
const STATE_PREFIX = "provider-prime/";
export const isSliceDelta = (delta: ThreadDelta): delta is StateDelta =>
  delta.kind === "extension.state" && delta.extensionKind.startsWith(STATE_PREFIX);

interface Thread {
  sent: Map<string, string>;
  pending: Map<string, { delta: StateDelta; signature: string }>;
  lastFlush: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Leading edge: the first change after a quiet period goes out at once. Trailing edge: changes within `delayMs` of the last send go out together when it has passed. */
export class SliceCoalescer {
  private readonly threads = new Map<string, Thread>();
  constructor(
    private readonly send: (threadId: string, deltas: ThreadDelta[]) => void,
    private readonly delayMs = 300,
  ) {}

  push(threadId: string, delta: StateDelta): void {
    const thread = this.thread(threadId);
    const signature = JSON.stringify(delta.payload);
    if (thread.sent.get(delta.extensionKind) === signature) thread.pending.delete(delta.extensionKind);
    else thread.pending.set(delta.extensionKind, { delta, signature });
    if (!thread.pending.size || thread.timer) return;
    const wait = thread.lastFlush + this.delayMs - Date.now();
    if (wait <= 0) this.flush(threadId);
    else thread.timer = setTimeout(() => this.flush(threadId), wait);
  }

  flush(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    clearTimeout(thread.timer);
    thread.timer = undefined;
    if (!thread.pending.size) return;
    const deltas = [...thread.pending.values()];
    thread.pending.clear();
    thread.lastFlush = Date.now();
    for (const { delta, signature } of deltas) thread.sent.set(delta.extensionKind, signature);
    this.send(
      threadId,
      deltas.map(({ delta }) => delta),
    );
  }

  private thread(threadId: string): Thread {
    let thread = this.threads.get(threadId);
    if (!thread) this.threads.set(threadId, (thread = { sent: new Map(), pending: new Map(), lastFlush: 0 }));
    return thread;
  }
}
