// The Info tab's data read from the daemon in one go: what it shows while no bridge is attached, and what `bb prime` prints.
import type { DaemonClient } from "./bridge/daemon-client.js";
import { cronList, heartbeatList, sessionList } from "./daemon-schemas.js";
import { contextTree } from "./panel.js";
import type { Snapshot } from "./panel-contract.js";
import { heartbeatRows, readHarnessFile, scheduleRows } from "./roster.js";
import { harnessSummary } from "./state.js";

export async function snapshot(daemon: DaemonClient, sessionId: string): Promise<Snapshot> {
  const { sessions } = sessionList.parse(await daemon.request({ type: "list", all: true }));
  const row = sessions.find((s) => s.sessionId === sessionId);
  if (!row?.sessionFile) throw new Error(`Prime session ${sessionId} is not on this daemon`);
  // Each part stands alone: a heartbeat list the daemon refuses must not blank the cost tree and the harness.
  const [jobs, schedules, harness, usage] = await Promise.all([
    daemon.request({ type: "heartbeats_list", activeSessionId: row.activeSessionId }).then(
      (r) => heartbeatRows(heartbeatList.parse(r)),
      () => [],
    ),
    daemon.request({ type: "cron_list", activeSessionId: row.activeSessionId }).then(
      (r) => scheduleRows(cronList.parse(r)),
      () => [],
    ),
    readHarnessFile(row.sessionFile, sessionId).catch(() => null),
    contextTree(daemon, sessionId).catch(() => ({ rows: [] })),
  ]);
  return { heartbeats: { heartbeats: jobs }, schedules: { schedules }, usage, harness: harnessSummary(harness) };
}
