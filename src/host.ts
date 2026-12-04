import os from "node:os";
import { join } from "node:path";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import {
  experimental_defineHostEntry,
  experimental_nativeRootsHostContract,
  type ExperimentalHostRpcContext,
} from "@get-bb/plugin-sdk/host";
import { primeHostSignals, primePanelContract } from "./panel-contract.js";
import { resolvePrimeNativeRoots } from "./native-roots.js";
import { DaemonClient } from "./bridge/daemon-client.js";
import { AgentRoster } from "./roster.js";
import { SessionCatalog } from "./session-catalog.js";
import { snapshot } from "./snapshot.js";
import * as panel from "./panel.js";
import { readPrimeSettings } from "./prime-settings.js";
import { installBbSkill } from "./bb-skill.js";
import { unloadWorker } from "./unload-worker.js";
import { ClaimStore } from "./bridge/session-state.js";

/** The link records the bridge keeps next to the host's data dir (`<bb home>/plugins/<id>/bridge-data`). */
const claimsOf = (hostDataDir: string) => new ClaimStore(join(hostDataDir, "..", "bridge-data", "claims"));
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
/** One signal per quiet second of roster changes: the server refreshes the reads that show the roster. */
let rosterSignal: (() => void) | undefined;
function announceRoster(
  context: Pick<ExperimentalHostRpcContext<typeof primeHostSignals>, "experimental_emitSignal">,
): void {
  if (rosterSignal) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  rosterSignal = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      void context.experimental_emitSignal("rosterChanged", null).catch(() => undefined);
    }, ROSTER_SIGNAL_MS);
  };
  agents.onChange(rosterSignal);
  client.onFrame((frame) => {
    if (frame.type === "roster_update" || frame.type === "heartbeats_changed") rosterSignal?.();
  });
}
const ROSTER_SIGNAL_MS = 1000;
let watching = false;
/** The saved sessions have no daemon push, so the sessions directory is watched: a session file that came, went or changed makes the next read ask the daemon. */
function watchSessions(context: {
  experimental_watch: (
    options: { rootPath: string; debounceMs?: number },
    listener: (event: { kind: "changed" | "rescan-required" | "watch-error" }) => void,
  ) => Promise<unknown>;
}): void {
  if (watching) return;
  watching = true;
  void context
    .experimental_watch(
      {
        rootPath: join(process.env.PRIME_AGENT_CODING_AGENT_DIR || join(os.homedir(), ".prime", "agent"), "sessions"),
        debounceMs: 300,
      },
      (event) => {
        // A watch that errors or must rescan (the directory was removed and made again) is put up again by the next roster read.
        if (event.kind !== "changed") watching = false;
        catalog.markDirty();
        rosterSignal?.();
      },
    )
    .catch(() => (watching = false));
}
const hostContract = defineRpcContract({ ...primePanelContract, ...experimental_nativeRootsHostContract });
export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: primeHostSignals,
  handlers: {
    resolveNativeRoots: async () => resolvePrimeNativeRoots({ home: os.homedir(), env: process.env }),
    roster: async (_input, context) => {
      await daemon();
      watchSessions(context);
      announceRoster(context);
      return { sessions: await catalog.rows() };
    },
    snapshot: async ({ sessionId }) => snapshot(await daemon(), sessionId),
    goal: async ({ sessionId }) => panel.sessionGoal(await daemon(), sessionId),
    sessionAction: async (action) => panel.sessionAction(await daemon(), action),
    cancelSubagent: async ({ sessionId }) => panel.cancelSubagent(await daemon(), agents, sessionId),
    daemonSwitches: () => readPrimeSettings(),
    unloadWorker: async ({ sessionId }) => {
      await unloadWorker(await daemon(), sessionId);
      return null;
    },
    claimThreads: async (_input, { experimental_paths }) =>
      (await claimsOf(experimental_paths.dataDir).all()).map((c) => c.bbThreadId),
    forgetClaims: async ({ threadIds }, { experimental_paths }) => {
      const claims = claimsOf(experimental_paths.dataDir);
      for (const id of threadIds) await claims.delete(id);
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
