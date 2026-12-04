// State slices reach bb as extension.state deltas; bb stores one DB row per delta, so a slice is sent only when its value changed.
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

type StateDelta = Extract<ThreadDelta, { kind: "extension.state" }>;
const STATE_PREFIX = "provider-prime/";
export const isSliceDelta = (delta: ThreadDelta): delta is StateDelta =>
  delta.kind === "extension.state" && delta.extensionKind.startsWith(STATE_PREFIX);

/** Remembers what each thread's slices last said, so a repeat is not sent again. */
export class SliceChanges {
  private readonly sent = new Map<string, string>();
  changed(threadId: string, delta: StateDelta): boolean {
    const key = `${threadId}\u0000${delta.extensionKind}`;
    const signature = JSON.stringify(delta.payload);
    if (this.sent.get(key) === signature) return false;
    this.sent.set(key, signature);
    return true;
  }
  forget(threadId: string): void {
    for (const key of this.sent.keys()) if (key.startsWith(`${threadId}\u0000`)) this.sent.delete(key);
  }
}
