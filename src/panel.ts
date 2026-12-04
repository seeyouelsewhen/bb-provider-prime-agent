// Host-side Prime tab actions: each one is a single daemon command on the session a bb thread is attached to.
import { homedir } from "node:os";
import { z } from "zod";
import type { DaemonClient } from "./bridge/daemon-client.js";
import { sessionList } from "./daemon-schemas.js";
import { withoutBbTag, type AgentRoster } from "./roster.js";
import type {
  HeartbeatAction,
  McpConnections,
  SessionAction,
  SessionActionResult,
  SessionStats,
  SwitchChange,
} from "./panel-contract.js";
import { activeGoal, type Goal, type UsageRow } from "./state.js";

export async function activeSessionId(daemon: DaemonClient, sessionId: string): Promise<string> {
  const { sessions } = sessionList.parse(await daemon.request({ type: "list", all: true }));
  const row = sessions.find((s) => s.sessionId === sessionId);
  if (!row) throw new Error(`Prime session ${sessionId} is not on this daemon`);
  return row.activeSessionId;
}
const command = async (daemon: DaemonClient, sessionId: string, body: Record<string, unknown>) =>
  daemon.request({ ...body, activeSessionId: await activeSessionId(daemon, sessionId) });

const usage = z.object({ totalTokens: z.number(), cost: z.object({ total: z.number() }).loose() }).loose();
interface TreeNode {
  id: string;
  label: string;
  status: string;
  model?: { id: string } | null;
  contextUsage?: { percent: number } | null;
  ownUsage: z.infer<typeof usage>;
  totalUsage: z.infer<typeof usage>;
  children: TreeNode[];
}
const treeNode: z.ZodType<TreeNode> = z.lazy(() =>
  z
    .object({
      id: z.string(),
      label: z.string(),
      status: z.string(),
      model: z.object({ id: z.string() }).loose().nullable().optional(),
      contextUsage: z.object({ percent: z.number() }).loose().nullable().optional(),
      ownUsage: usage,
      totalUsage: usage,
      children: z.array(treeNode),
    })
    .loose(),
);
/** get_context_tree, flattened depth-first like the TUI's /context rows. */
export async function contextTree(daemon: DaemonClient, sessionId: string): Promise<{ rows: UsageRow[] }> {
  const root = treeNode.parse(await command(daemon, sessionId, { type: "get_context_tree" }));
  const rows: UsageRow[] = [];
  const walk = (node: TreeNode, depth: number) => {
    rows.push({
      id: node.id,
      depth,
      label: withoutBbTag(node.label),
      status: node.status,
      model: node.model?.id ?? null,
      ownTokens: node.ownUsage.totalTokens,
      ownCost: node.ownUsage.cost.total,
      totalTokens: node.totalUsage.totalTokens,
      totalCost: node.totalUsage.cost.total,
      contextPercent: node.contextUsage?.percent ?? null,
    });
    for (const child of node.children) walk(child, depth + 1);
  };
  walk(root, 0);
  return { rows };
}

const stats = z
  .object({
    sessionFile: z.string(),
    sessionId: z.string(),
    userMessages: z.number(),
    assistantMessages: z.number(),
    toolCalls: z.number(),
    toolResults: z.number(),
    totalMessages: z.number(),
    cost: z.number(),
  })
  .loose();
export async function sessionStats(daemon: DaemonClient, sessionId: string): Promise<SessionStats> {
  return stats.parse(await command(daemon, sessionId, { type: "get_session_stats" }));
}
export async function systemPrompt(daemon: DaemonClient, sessionId: string): Promise<{ systemPrompt: string }> {
  return z.object({ systemPrompt: z.string() }).parse(await command(daemon, sessionId, { type: "get_system_prompt" }));
}

const mcp = z.object({
  connections: z.array(
    z.object({ server: z.string(), label: z.string(), connected: z.boolean(), transport: z.string() }).loose(),
  ),
});
/** The connected servers (sign-in stays in the TUI). */
export async function mcpConnections(daemon: DaemonClient, sessionId: string): Promise<McpConnections> {
  const { connections } = mcp.parse(await command(daemon, sessionId, { type: "get_mcp_connections" }));
  return {
    connected: connections
      .filter((c) => c.connected)
      .map(({ server, label, transport }) => ({ server, label, transport })),
  };
}

/** The daemon session carries bb's thread title (`[bb] <title>`, bb's own tag for provider-side names); a name another session holds gets the session id as a suffix. */
export async function renameSession(daemon: DaemonClient, sessionId: string, title: string) {
  const name = `[bb] ${title}`;
  await command(daemon, sessionId, { type: "rename", name }).catch(() =>
    command(daemon, sessionId, { type: "rename", name: `${name} (${sessionId.slice(0, 8)})` }),
  );
}

export async function heartbeatManage(daemon: DaemonClient, sessionId: string, jobId: string, action: HeartbeatAction) {
  await command(daemon, sessionId, { type: "heartbeat_manage", jobId, action });
}
/** `/goal pause|resume|clear` is a session command; `steer` makes the daemon run it at once, mid-turn too (a follow-up would wait for the turn to end). */
export async function goalControl(daemon: DaemonClient, sessionId: string, action: "pause" | "resume" | "clear") {
  await command(daemon, sessionId, { type: "prompt", message: `/goal ${action}`, streamingBehavior: "steer" });
}

/** `/refine rollback <id>` undoes one harness refinement; the daemon runs it as a session command at once. */
export async function harnessRollback(daemon: DaemonClient, sessionId: string, refinementId: string) {
  await command(daemon, sessionId, {
    type: "prompt",
    message: `/refine rollback ${refinementId}`,
    streamingBehavior: "steer",
  });
}

const SWITCH_COMMANDS = {
  autoCompaction: (value: boolean) => ({ type: "set_auto_compaction", enabled: value }),
  autoRetry: (value: boolean) => ({ type: "set_auto_retry", enabled: value }),
} as const;

const switchSessions = new WeakMap<DaemonClient, Promise<string>>();
/** The daemon's set_* switches need a session to ride on but change prime's global settings: an in-memory session of this connection carries them. A daemon restart forgets it, so it is created again after every reconnect. */
function switchSession(daemon: DaemonClient): Promise<string> {
  let session = switchSessions.get(daemon);
  if (!session) {
    session = daemon
      .request({ type: "create", noSession: true, lifecycle: "client_owned", config: { cwd: homedir() } })
      .then((data) => z.object({ activeSessionId: z.string() }).loose().parse(data).activeSessionId);
    switchSessions.set(daemon, session);
    session.catch(() => switchSessions.delete(daemon));
    daemon.onReconnect(() => switchSessions.delete(daemon));
  }
  return session;
}

/** Changes one of prime's global switches (every session, the TUI and the CLI see it). */
export async function setSwitch(daemon: DaemonClient, change: SwitchChange) {
  const command = SWITCH_COMMANDS[change.setting] as (value: boolean) => Record<string, unknown>;
  await daemon.request({ ...command(change.value), activeSessionId: await switchSession(daemon) });
}

/** One stop, delete or rename of a session from the sessions page: the prime TUI's own commands, answered with what the daemon says happened (a `success` reply can still have changed nothing). */
export async function sessionAction(daemon: DaemonClient, action: SessionAction): Promise<SessionActionResult> {
  const send = (command: Record<string, unknown>) => daemon.request(command);
  const field = (data: unknown, name: string) => (data as Record<string, unknown> | null | undefined)?.[name];
  const noEffect = (data: unknown): SessionActionResult => {
    const why = field(data, "error") ?? field(data, "reason") ?? field(data, "ok") ?? data;
    return { ok: false, message: typeof why === "string" ? why : JSON.stringify(why ?? "nothing changed") };
  };
  switch (action.action) {
    case "archive":
      await send({ type: "kill", activeSessionId: action.activeSessionId });
      return { ok: true, message: "" };
    case "stopSubagent": {
      const data = await send({
        type: "cancel_rlm_child",
        activeSessionId: action.parentActiveSessionId,
        childId: action.childId,
      });
      return field(data, "cancelled") === false ? noEffect(data) : { ok: true, message: "" };
    }
    case "deleteSubagent": {
      const data = await send({
        type: "delete_rlm_subagent",
        activeSessionId: action.parentActiveSessionId,
        childId: action.childId,
      });
      return field(data, "deleted") === false ? noEffect(data) : { ok: true, message: "" };
    }
    case "deleteFile": {
      const data = await send({ type: "delete_saved_session", sessionPath: action.sessionFile });
      return field(data, "ok") === false ? noEffect(data) : { ok: true, message: "" };
    }
    case "rename": {
      const name = action.name.trim();
      if (!name) return { ok: false, message: "A name is needed." };
      const data = action.activeSessionId
        ? await send({ type: "rename", activeSessionId: action.activeSessionId, name })
        : await send({ type: "rename_saved_session", sessionPath: action.sessionFile, name });
      return field(data, "ok") === false ? noEffect(data) : { ok: true, message: "" };
    }
  }
}

/** Cancels the subagent a session is: the roster row names its parent's worker and its child id. A session that is not a subagent is refused. */
export async function cancelSubagent(daemon: DaemonClient, agents: AgentRoster, sessionId: string): Promise<null> {
  const summary = agents.rowOf(sessionId)?.summary as
    | { rlmChildId?: string | null; parentActiveSessionId?: string | null }
    | undefined;
  if (!summary?.rlmChildId || !summary.parentActiveSessionId) throw new Error("This session is not a subagent.");
  const data = (await daemon.request({
    type: "cancel_rlm_child",
    activeSessionId: summary.parentActiveSessionId,
    childId: summary.rlmChildId,
  })) as { cancelled?: boolean; reason?: string; error?: string } | null;
  if (data?.cancelled === false) throw new Error(data.reason ?? data.error ?? "The subagent could not be cancelled.");
  return null;
}

/** The goal of a session, from the daemon's own state; null when the session is not loaded or has none (an idle goal is no goal). */
export async function sessionGoal(daemon: DaemonClient, sessionId: string): Promise<Goal | null> {
  // Only loaded sessions have an active id; a row without one is not this session.
  const { sessions } = z
    .object({ sessions: z.array(z.object({ sessionId: z.string(), activeSessionId: z.string().optional() }).loose()) })
    .parse(await daemon.request({ type: "list" }));
  const row = sessions.find((s) => s.sessionId === sessionId);
  if (!row?.activeSessionId) return null;
  const state = z
    .object({ goal: z.unknown().optional() })
    .loose()
    .parse(await daemon.request({ type: "get_connection_state", activeSessionId: row.activeSessionId }));
  return activeGoal(state.goal);
}
