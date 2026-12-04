import { describe, expect, it } from "vitest";
import type { DaemonClient, Frame } from "../src/bridge/daemon-client.js";
import { AgentRoster } from "../src/roster.js";
import { SessionCatalog, sessionLabel } from "../src/session-catalog.js";

const file = (id: string) => `/sessions/${id}.jsonl`;
const listed = (id: string, over: Record<string, unknown> = {}) => ({
  sessionId: id,
  activeSessionId: id,
  sessionFile: file(id),
  cwd: "/w/app",
  lifecycle: "live",
  messageCount: 3,
  created: "2026-12-03T08:00:00Z",
  modified: "2026-12-03T09:00:00Z",
  ...over,
});
const rosterRow = (sessionId: string, status: string, over: Record<string, unknown> = {}) => ({
  agentId: file(sessionId),
  status,
  summary: { sessionId, ...over },
});

async function catalog(sessions: unknown[], roster: unknown[] = [], jobs: unknown[] = []) {
  const frames: ((f: Frame) => void)[] = [];
  const requests: string[] = [];
  let list = sessions;
  const daemon = {
    request: async (command: { type: string }) => {
      requests.push(command.type);
      if (command.type === "list") return { sessions: list };
      if (command.type === "roster_subscribe") return { roster };
      return { heartbeats: jobs };
    },
    onFrame: (l: (f: Frame) => void) => frames.push(l),
    onReconnect: () => undefined,
  } as unknown as DaemonClient;
  const agents = new AgentRoster();
  await agents.track(daemon);
  return {
    c: new SessionCatalog(daemon, agents),
    requests,
    push: (f: Frame) => frames.forEach((l) => l(f)),
    setList: (next: unknown[]) => (list = next),
  };
}

describe("session catalog rows", () => {
  it("nests a subagent by its parent's file even when the parent has no loaded worker, and keeps a fork a root", async () => {
    const { c } = await catalog([
      listed("root", { activeSessionId: "root" }),
      listed("kid", {
        rlmDepth: 1,
        runtimeKind: "subagent",
        parentSessionPath: file("root"),
        parentActiveSessionId: null,
      }),
      listed("grandkid", { rlmDepth: 2, runtimeKind: "subagent", parentSessionPath: file("kid") }),
      listed("fork", { rlmDepth: 0, parentSessionPath: file("root") }),
      listed("lost", { rlmDepth: 1, runtimeKind: "subagent", parentSessionPath: "/gone.jsonl" }),
    ]);
    const rows = await c.rows();
    expect(rows.map((r) => [r.sessionId, r.parentSessionId, r.isSubagent])).toEqual([
      ["root", null, false],
      ["kid", "root", true],
      ["grandkid", "kid", true],
      ["fork", null, false],
      ["lost", null, true],
    ]);
  });
  it("keys a row by the durable session id whatever the worker's id is", async () => {
    const { c } = await catalog([listed("s", { activeSessionId: "5d6491b52c95" })]);
    expect((await c.rows())[0]!.sessionId).toBe("s");
  });
  it("hides drafts, decision children and empty unnamed sessions, but lists a named empty one and an empty subagent", async () => {
    const { c } = await catalog([
      listed("draft", { lifecycle: "draft" }),
      listed("decision", { decisionChild: true, rlmDepth: 1 }),
      listed("empty", { messageCount: 0 }),
      listed("named", { messageCount: 0, sessionName: "named" }),
      listed("kid", { messageCount: 0, rlmDepth: 1, runtimeKind: "subagent" }),
    ]);
    expect((await c.rows()).map((r) => r.sessionId)).toEqual(["named", "kid"]);
  });
  it("keeps archived sessions, marked, for the Archived filter", async () => {
    const { c } = await catalog([listed("a", { lifecycle: "archived" }), listed("b")]);
    expect((await c.rows()).map((r) => [r.sessionId, r.lifecycle])).toEqual([
      ["a", "archived"],
      ["b", "live"],
    ]);
  });
  it("takes the state and the cost from the live roster, and says a session is inactive without one", async () => {
    const { c } = await catalog(
      [listed("run", { totalUsage: { cost: 1 }, usage: { cost: 0.5 } }), listed("idle"), listed("off")],
      [
        rosterRow("run", "running", {
          totalUsage: { inputTokens: 1, outputTokens: 1, cost: 2 },
          usage: { inputTokens: 1, outputTokens: 1, cost: 0.7 },
        }),
        rosterRow("idle", "idle"),
      ],
    );
    expect((await c.rows()).map((r) => [r.status, r.cost, r.ownCost])).toEqual([
      ["running", 2, 0.7],
      ["idle", null, null],
      ["inactive", null, null],
    ]);
  });
  it("sorts by the last activity, falling back to the file's modified time, and marks an attached client", async () => {
    const { c } = await catalog([
      listed("a", { lastActivityAt: "2026-12-03T10:00:00Z", attachedClients: 1 }),
      listed("b", { lastActivityAt: undefined }),
    ]);
    const rows = await c.rows();
    expect(rows.map((r) => [r.lastActivityAt, r.attached])).toEqual([
      ["2026-12-03T10:00:00Z", true],
      ["2026-12-03T09:00:00Z", false],
    ]);
  });
  it("counts each session's heartbeat jobs and the active ones", async () => {
    const job = (over: object) => ({
      job: { id: "j", status: "active", prompt: "p", schedule: { expression: "x" }, runCount: 0, ...over },
    });
    const { c } = await catalog(
      [listed("s"), listed("t")],
      [],
      [job({ sessionId: "s" }), job({ sessionId: "s", status: "paused" })],
    );
    expect((await c.rows()).map((r) => r.heartbeats)).toEqual([
      { total: 2, active: 1 },
      { total: 0, active: 0 },
    ]);
  });
  it("asks the daemon only when the list went stale or the roster changed shape: a cost tick costs no request", async () => {
    const { c, requests, push, setList } = await catalog([listed("s")], [rosterRow("s", "idle")]);
    await c.rows();
    await c.rows();
    const reads = () => requests.filter((r) => r === "list").length;
    expect(reads()).toBe(1);
    push({ type: "roster_update", changed: [rosterRow("s", "running")], removed: [], resync: false });
    await c.rows();
    expect(reads()).toBe(1);
    setList([listed("s"), listed("n")]);
    push({ type: "roster_update", changed: [rosterRow("n", "idle")], removed: [], resync: false });
    expect((await c.rows()).map((r) => r.sessionId)).toEqual(["s", "n"]);
    expect(reads()).toBe(2);
    push({ type: "heartbeats_changed" });
    await c.rows();
    expect(reads()).toBe(3);
  });
});

describe("session attention", () => {
  it("marks a failed or recovering session and one parked on quota, and gives the actions the ids they need", async () => {
    const { c } = await catalog(
      [
        listed("f"),
        listed("r"),
        listed("q", { isQuotaParked: true }),
        listed("ok", {
          activeSessionId: "worker1",
          rlmChildId: "sub-1",
          parentActiveSessionId: "parent1",
          sessionName: "n",
        }),
      ],
      [
        { ...rosterRow("f", "idle"), statusLabel: "failed" },
        { ...rosterRow("r", "idle"), statusLabel: "recovering" },
        rosterRow("ok", "running"),
      ],
    );
    const rows = await c.rows();
    expect(rows.map((r) => r.attention)).toEqual(["failed", "recovering", "parked", null]);
    expect(rows[3]).toMatchObject({ workerId: "worker1", childId: "sub-1", parentWorkerId: "parent1", name: "n" });
    expect(rows[0]!.workerId).toBe("f");
  });
  it("has no worker id for a session that is not loaded", async () => {
    const { c } = await catalog([listed("off")]);
    expect((await c.rows())[0]!.workerId).toBeNull();
  });
});

describe("session label", () => {
  it("is the name, else the first message with whitespace collapsed, else the folder, else the id", () => {
    const base = { sessionId: "01a23b6e-ece6", cwd: "/w/My App/" };
    expect(sessionLabel({ ...base, sessionName: "[bb] named" })).toBe("named");
    expect(sessionLabel({ ...base, sessionName: null, firstMessage: "do\n  this   now" })).toBe("do this now");
    expect(sessionLabel({ ...base, firstMessage: "x".repeat(200) })).toHaveLength(90);
    expect(sessionLabel({ ...base, firstMessage: "(no messages)" })).toBe("My App");
    expect(sessionLabel({ sessionId: "01a23b6e-ece6" })).toBe("01a23b6e");
  });
});
