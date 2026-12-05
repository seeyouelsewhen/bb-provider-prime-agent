import type { DaemonClient } from "./daemon-client.js";
import { type DaemonEventAdapter, stateIsIdle } from "./daemon-events.js";

// One bounded daemon wait per held end, shared by root and child attachments.
const waits = new WeakMap<DaemonEventAdapter, number>();

export async function settleRun(
  daemon: DaemonClient,
  activeId: string,
  adapter: DaemonEventAdapter,
  attached: () => boolean,
  settled: () => void,
): Promise<void> {
  const { activeRun, heldEndId } = adapter;
  const current = () =>
    attached() &&
    adapter.activeRun === activeRun &&
    adapter.heldEndId === heldEndId &&
    adapter.pendingEnd &&
    !adapter.holdEnd;
  if (!current()) return;
  const read = () => daemon.request({ type: "get_state", activeSessionId: activeId }).catch(() => undefined);
  const state = await read();
  if (!current() || !state) return;
  if (stateIsIdle(state, adapter.endedByAbort)) {
    settled();
    return;
  }
  if (waits.get(adapter) === heldEndId) return;
  waits.set(adapter, heldEndId);
  const result = await daemon
    .request({ type: "wait_for_idle", activeSessionId: activeId, timeoutMs: 5000 })
    .catch(() => ({ timedOut: true }));
  if (!current() || (result as { timedOut?: boolean } | undefined)?.timedOut) return;
  const fresh = await read();
  if (current() && fresh && stateIsIdle(fresh, adapter.endedByAbort)) settled();
}
