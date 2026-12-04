import { describe, expect, it } from "vitest";
import type { DaemonClient, Frame } from "../src/bridge/daemon-client.js";
import { childEvent } from "../src/bridge/daemon-events.js";
import * as panel from "../src/panel.js";
import type { LineageRow } from "../src/panel-contract.js";
import { AgentRoster, mergeRosters } from "../src/roster.js";

const SESSION = { sessionId: "durable-1", activeSessionId: "live-1", sessionFile: "/s.jsonl" };
/** A daemon that records commands and answers by command type. */
function fakeDaemon(replies: Record<string, unknown>) {
  const commands: Record<string, unknown>[] = [];
  const frames: ((frame: Frame) => void)[] = [];
  const reconnects: (() => void)[] = [];
  const daemon = {
    request: async (command: Record<string, unknown>) => {
      commands.push(command);
      return command.type === "list" ? { sessions: [SESSION] } : replies[String(command.type)];
    },
    onFrame: (listener: (frame: Frame) => void) => frames.push(listener),
    onReconnect: (listener: () => void) => reconnects.push(listener),
  } as unknown as DaemonClient;
  return {
    daemon,
    commands,
    push: (frame: Frame) => frames.forEach((f) => f(frame)),
    reconnect: () => reconnects.forEach((r) => r()),
  };
}
const usage = (totalTokens: number, cost: number) => ({ totalTokens, cost: { total: cost } });

describe("Prime tab host actions", () => {
  it("pauses and resumes a heartbeat with the daemon's own command", async () => {
    const { daemon, commands } = fakeDaemon({});
    await panel.heartbeatManage(daemon, "durable-1", "job-1", "pause");
    expect(commands.filter((c) => c.type !== "list")).toEqual([
      { type: "heartbeat_manage", jobId: "job-1", action: "pause", activeSessionId: "live-1" },
    ]);
  });
  it("runs /goal pause|resume|clear as a prompt for the attached session", async () => {
    const { daemon, commands } = fakeDaemon({});
    await panel.goalControl(daemon, "durable-1", "pause");
    await panel.goalControl(daemon, "durable-1", "clear");
    expect(commands.filter((c) => c.type !== "list")).toEqual([
      { type: "prompt", message: "/goal pause", streamingBehavior: "steer", activeSessionId: "live-1" },
      { type: "prompt", message: "/goal clear", streamingBehavior: "steer", activeSessionId: "live-1" },
    ]);
  });
  it("rolls a harness refinement back with /refine rollback as a steering prompt", async () => {
    const { daemon, commands } = fakeDaemon({});
    await panel.harnessRollback(daemon, "durable-1", "refine_1");
    expect(commands.filter((c) => c.type !== "list")).toEqual([
      { type: "prompt", message: "/refine rollback refine_1", streamingBehavior: "steer", activeSessionId: "live-1" },
    ]);
  });
  it("flattens get_context_tree depth-first with own and total spend", async () => {
    const leaf = {
      id: "sub-1",
      label: "child",
      status: "done",
      ownUsage: usage(5, 0.1),
      totalUsage: usage(5, 0.1),
      children: [],
      model: { id: "m2" },
    };
    const { daemon } = fakeDaemon({
      get_context_tree: {
        id: "root",
        label: "root",
        status: "active",
        ownUsage: usage(10, 0.2),
        totalUsage: usage(15, 0.3),
        children: [leaf],
        model: { id: "m1" },
        contextUsage: { percent: 2.5 },
      },
    });
    expect((await panel.contextTree(daemon, "durable-1")).rows).toEqual([
      {
        id: "root",
        depth: 0,
        label: "root",
        status: "active",
        model: "m1",
        ownTokens: 10,
        ownCost: 0.2,
        totalTokens: 15,
        totalCost: 0.3,
        contextPercent: 2.5,
      },
      {
        id: "sub-1",
        depth: 1,
        label: "child",
        status: "done",
        model: "m2",
        ownTokens: 5,
        ownCost: 0.1,
        totalTokens: 5,
        totalCost: 0.1,
        contextPercent: null,
      },
    ]);
  });
  it("lists only the connected MCP servers", async () => {
    const connection = (server: string, connected: boolean) => ({
      server,
      label: server,
      connected,
      transport: "http",
    });
    const { daemon } = fakeDaemon({
      get_mcp_connections: { connections: [connection("a", true), connection("b", false), connection("c", false)] },
    });
    expect(await panel.mcpConnections(daemon, "durable-1")).toEqual({
      connected: [{ server: "a", label: "a", transport: "http" }],
    });
  });
  it("reads session stats and the system prompt with their daemon commands", async () => {
    const stats = {
      sessionFile: "/s.jsonl",
      sessionId: "durable-1",
      userMessages: 1,
      assistantMessages: 2,
      toolCalls: 3,
      toolResults: 3,
      totalMessages: 6,
      cost: 0.5,
    };
    const { daemon, commands } = fakeDaemon({ get_session_stats: stats, get_system_prompt: { systemPrompt: "p" } });
    expect(await panel.sessionStats(daemon, "durable-1")).toEqual(stats);
    expect(await panel.systemPrompt(daemon, "durable-1")).toEqual({ systemPrompt: "p" });
    expect(commands.map((c) => c.type).filter((t) => t !== "list")).toEqual(["get_session_stats", "get_system_prompt"]);
  });
  it("fails for a session the daemon does not know", async () => {
    const { daemon } = fakeDaemon({});
    await expect(panel.heartbeatManage(daemon, "other", "j", "stop")).rejects.toThrow(/not on this daemon/);
  });
});

const rosterRow = (summary: Record<string, unknown>, status = "idle", agentId = String(summary.sessionId)) => ({
  agentId,
  status,
  summary,
});
const totals = (inputTokens: number, outputTokens: number, cost: number) => ({ inputTokens, outputTokens, cost });
async function trackedRoster(rows: unknown[]) {
  const { daemon, push } = fakeDaemon({ roster_subscribe: { roster: rows } });
  const agents = new AgentRoster();
  await agents.track(daemon);
  return { agents, push };
}

describe("usage tree from the roster", () => {
  it("lists the session and its descendants depth first with input plus output tokens, and takes context shares from the caller", async () => {
    const { agents, push } = await trackedRoster([
      rosterRow(
        {
          sessionId: "root",
          sessionName: "Root",
          model: { modelId: "m" },
          usage: totals(90, 10, 0.5),
          totalUsage: totals(130, 20, 0.8),
        },
        "running",
      ),
      rosterRow(
        {
          sessionId: "c1",
          parentSessionId: "root",
          rlmChildId: "sub-1",
          sessionName: "[bb] child",
          usage: totals(30, 10, 0.3),
          totalUsage: totals(30, 10, 0.3),
        },
        "inactive",
        "root#c1",
      ),
      rosterRow({ sessionId: "other", usage: totals(1, 1, 9) }),
    ]);
    const context = (id: string) => (id === "root" ? 12.5 : null);
    expect(agents.usageRows("root", context)).toEqual([
      {
        id: "root",
        depth: 0,
        label: "Root",
        status: "running",
        model: "m",
        ownTokens: 100,
        ownCost: 0.5,
        totalTokens: 150,
        totalCost: 0.8,
        contextPercent: 12.5,
      },
      {
        id: "root#c1",
        depth: 1,
        label: "child",
        status: "inactive",
        model: null,
        ownTokens: 40,
        ownCost: 0.3,
        totalTokens: 40,
        totalCost: 0.3,
        contextPercent: null,
      },
    ]);
    expect(agents.usageRows("root", context, (child) => (child === "sub-1" ? "error" : undefined))[1]!.status).toBe(
      "error",
    );
    push({ type: "roster_update", changed: [], removed: ["root#c1"], resync: false });
    expect(agents.usageRows("root", context).map((r) => r.id)).toEqual(["root"]);
    push({ type: "roster_update", changed: [], removed: [], resync: true });
    expect(agents.usageRows("root", context)).toEqual([]);
  });
});

describe("usage tree parity", () => {
  it("the roster's rows and get_context_tree agree on tokens and cost (recorded from a live session with cache reads and one subagent)", async () => {
    const { agents } = await trackedRoster([
      rosterRow(
        {
          sessionId: "root",
          sessionName: "r",
          usage: totals(115091, 484, 0.33157125),
          totalUsage: totals(149408, 557, 0.54716),
        },
        "idle",
      ),
      rosterRow(
        {
          sessionId: "c",
          parentSessionId: "root",
          sessionName: "ponger",
          usage: totals(34317, 73, 0.21558875),
          totalUsage: totals(34317, 73, 0.21558875),
        },
        "inactive",
        "root#sub-1",
      ),
    ]);
    const node = (
      id: string,
      label: string,
      own: [number, number],
      total: [number, number],
      children: unknown[] = [],
    ) => ({
      id,
      label,
      status: "active",
      ownUsage: { totalTokens: own[0], cost: { total: own[1] } },
      totalUsage: { totalTokens: total[0], cost: { total: total[1] } },
      children,
    });
    const { daemon } = fakeDaemon({
      get_context_tree: node(
        "root",
        "r",
        [115575, 0.33157125],
        [149965, 0.54716],
        [node("sub-1", "ponger", [34390, 0.21558875], [34390, 0.21558875])],
      ),
    });
    const fromTree = (await panel.contextTree(daemon, "durable-1")).rows;
    const fromRoster = agents.usageRows("root", () => null);
    const same = (rows: typeof fromTree) =>
      rows.map((r) => [r.depth, r.label, r.ownTokens, r.ownCost, r.totalTokens, r.totalCost]);
    expect(same(fromRoster)).toEqual(same(fromTree));
  });
});

describe("bb's provider-side session tag", () => {
  it("is stripped from names the Prime tab shows: roster rows and the usage tree (bb names the session '[bb] <title>')", async () => {
    const { agents } = await trackedRoster([
      rosterRow({ sessionId: "durable-1", sessionName: "[bb] Print three long texts" }),
    ]);
    expect(agents.usageRows("durable-1", () => null)[0]!.label).toBe("Print three long texts");
    const usage = { totalTokens: 1, cost: { total: 0 } };
    const { daemon } = fakeDaemon({
      get_context_tree: {
        id: "root",
        label: "[bb] Print three long texts",
        status: "active",
        ownUsage: usage,
        totalUsage: usage,
        children: [],
      },
    });
    expect((await panel.contextTree(daemon, "durable-1")).rows[0]!.label).toBe("Print three long texts");
  });
});

describe("rosters of several machines", () => {
  it("keep each machine's sessions and report the machine that failed, instead of showing it as empty", () => {
    const row = { sessionHandle: "a" } as LineageRow;
    expect(
      mergeRosters(
        ["host_1", "host_2", "host_3"],
        [
          { status: "fulfilled", value: { sessions: [row] } },
          { status: "rejected", reason: new Error("host unreachable") },
          { status: "fulfilled", value: { sessions: [] } },
        ],
      ),
    ).toEqual({
      sessions: [{ sessionHandle: "a", hostId: "host_1" }],
      errors: [{ hostId: "host_2", message: "host unreachable" }],
    });
  });
});

describe("prime's global switches", () => {
  it("send each switch as its daemon command on one in-memory session, created once", async () => {
    const { daemon, commands } = fakeDaemon({ create: { activeSessionId: "carrier" } });
    await panel.setSwitch(daemon, { setting: "autoCompaction", value: false });
    await panel.setSwitch(daemon, { setting: "autoRetry", value: true });
    expect(commands.map((c) => c.type)).toEqual(["create", "set_auto_compaction", "set_auto_retry"]);
    expect(commands[0]).toMatchObject({ noSession: true, lifecycle: "client_owned" });
    expect(commands.slice(1)).toEqual([
      { type: "set_auto_compaction", enabled: false, activeSessionId: "carrier" },
      { type: "set_auto_retry", enabled: true, activeSessionId: "carrier" },
    ]);
  });
  it("use a new session after the daemon restarted, which forgot the old one", async () => {
    const { daemon, commands, reconnect } = fakeDaemon({ create: { activeSessionId: "carrier" } });
    await panel.setSwitch(daemon, { setting: "autoRetry", value: true });
    reconnect();
    await panel.setSwitch(daemon, { setting: "autoRetry", value: false });
    expect(commands.map((c) => c.type)).toEqual(["create", "set_auto_retry", "create", "set_auto_retry"]);
  });
});

describe("delegation summary", () => {
  it("adds the child's progress note to a running card", () => {
    const event = childEvent({
      id: "c",
      activeSessionId: "a",
      status: "running",
      durationMs: 3000,
      model: "m",
      progressNote: "step 2 of 5",
    });
    expect(event).toMatchObject({ type: "delegation", status: "running", summary: "running 3s · m · step 2 of 5" });
  });
});

describe("session actions of the sessions page", () => {
  const act = (reply: unknown) => {
    const { daemon, commands } = fakeDaemon({
      kill: reply,
      cancel_rlm_child: reply,
      delete_rlm_subagent: reply,
      delete_saved_session: reply,
      rename: reply,
      rename_saved_session: reply,
    });
    return { daemon, commands };
  };
  it("sends the TUI's own commands: kill, cancel_rlm_child and delete_rlm_subagent through the parent, delete_saved_session, rename and rename_saved_session", async () => {
    const { daemon, commands } = act({});
    await panel.sessionAction(daemon, { action: "archive", activeSessionId: "w" });
    await panel.sessionAction(daemon, { action: "stopSubagent", parentActiveSessionId: "p", childId: "c" });
    await panel.sessionAction(daemon, { action: "deleteSubagent", parentActiveSessionId: "p", childId: "c" });
    await panel.sessionAction(daemon, { action: "deleteFile", sessionFile: "/f.jsonl" });
    await panel.sessionAction(daemon, { action: "rename", activeSessionId: "w", sessionFile: "/f", name: " new " });
    await panel.sessionAction(daemon, { action: "rename", activeSessionId: null, sessionFile: "/f", name: "new" });
    expect(commands).toEqual([
      { type: "kill", activeSessionId: "w" },
      { type: "cancel_rlm_child", activeSessionId: "p", childId: "c" },
      { type: "delete_rlm_subagent", activeSessionId: "p", childId: "c" },
      { type: "delete_saved_session", sessionPath: "/f.jsonl" },
      { type: "rename", activeSessionId: "w", name: "new" },
      { type: "rename_saved_session", sessionPath: "/f", name: "new" },
    ]);
  });
  it("reports a success reply that changed nothing as not done, with the daemon's reason", async () => {
    expect(
      await panel.sessionAction(act({ cancelled: false, reason: "not running" }).daemon, {
        action: "stopSubagent",
        parentActiveSessionId: "p",
        childId: "c",
      }),
    ).toEqual({ ok: false, message: "not running" });
    expect(
      await panel.sessionAction(act({ deleted: false, error: "busy" }).daemon, {
        action: "deleteSubagent",
        parentActiveSessionId: "p",
        childId: "c",
      }),
    ).toEqual({ ok: false, message: "busy" });
    expect(
      await panel.sessionAction(act({ ok: false, error: "gone" }).daemon, { action: "deleteFile", sessionFile: "/f" }),
    ).toEqual({ ok: false, message: "gone" });
    expect(await panel.sessionAction(act({ ok: true }).daemon, { action: "deleteFile", sessionFile: "/f" })).toEqual({
      ok: true,
      message: "",
    });
  });
  it("does not rename to an empty name", async () => {
    const { daemon, commands } = act({});
    expect(
      await panel.sessionAction(daemon, { action: "rename", activeSessionId: "w", sessionFile: "/f", name: "  " }),
    ).toMatchObject({ ok: false });
    expect(commands).toEqual([]);
  });
});
