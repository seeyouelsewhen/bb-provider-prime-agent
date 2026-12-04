import os from "node:os";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { experimental_defineHostEntry, experimental_nativeRootsHostContract } from "@get-bb/plugin-sdk/host";
import { primePanelContract } from "./panel-contract.js";
import { resolvePrimeNativeRoots } from "./native-roots.js";
import { DaemonClient } from "./bridge/daemon-client.js";
import { AgentRoster } from "./roster.js";
import { SessionCatalog } from "./session-catalog.js";
import { snapshot } from "./snapshot.js";
import * as panel from "./panel.js";
import { readPrimeSettings } from "./prime-settings.js";
import { installBbSkill } from "./bb-skill.js";
import { unloadWorker } from "./unload-worker.js";
export { createLogic, experimental_providerBridge, LOGIC_CONTRACT } from "./bridge/bridge.js";
installBbSkill();
/** One daemon connection for every panel read; the client itself retries a first connect that failed. */
const client = new DaemonClient();
const agents = new AgentRoster();
const catalog = new SessionCatalog(client, agents);
let tracking: Promise<void> | undefined;
async function daemon(): Promise<DaemonClient> {
  await client.hello();
  tracking ??= agents.track(client).catch((error: unknown) => {
    tracking = undefined;
    throw error;
  });
  await tracking;
  return client;
}
const hostContract = defineRpcContract({ ...primePanelContract, ...experimental_nativeRootsHostContract });
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    resolveNativeRoots: async () => resolvePrimeNativeRoots({ home: os.homedir(), env: process.env }),
    roster: async () => {
      await daemon();
      return { sessions: await catalog.rows() };
    },
    snapshot: async ({ sessionId }) => snapshot(await daemon(), sessionId),
    goal: async ({ sessionId }) => panel.sessionGoal(await daemon(), sessionId),
    sessionAction: async (action) => panel.sessionAction(await daemon(), action),
    cancelSubagent: async ({ sessionId }) => panel.cancelSubagent(await daemon(), agents, sessionId),
    daemonSwitches: () => readPrimeSettings(),
    unloadWorker: ({ sessionId }) => {
      // Runs after the call returns: the server does not wait for the worker to go.
      void daemon()
        .then((d) => unloadWorker(d, sessionId))
        .catch(() => undefined);
      return null;
    },
    setDaemonSwitch: async (change) => {
      await panel.setSwitch(await daemon(), change);
      return null;
    },
    sessionStats: async ({ sessionId }) => panel.sessionStats(await daemon(), sessionId),
    systemPrompt: async ({ sessionId }) => panel.systemPrompt(await daemon(), sessionId),
    mcpConnections: async ({ sessionId }) => panel.mcpConnections(await daemon(), sessionId),
    goalControl: async ({ sessionId, action }) => {
      await panel.goalControl(await daemon(), sessionId, action);
      return null;
    },
    harnessRollback: async ({ sessionId, refinementId }) => {
      await panel.harnessRollback(await daemon(), sessionId, refinementId);
      return null;
    },
    renameSession: async ({ sessionId, title }) => {
      await panel.renameSession(await daemon(), sessionId, title);
      return null;
    },
    heartbeatManage: async ({ sessionId, jobId, action }) => {
      await panel.heartbeatManage(await daemon(), sessionId, jobId, action);
      return null;
    },
  },
});
