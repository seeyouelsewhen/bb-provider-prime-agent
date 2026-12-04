import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient, Frame, SessionEvent } from "../src/bridge/daemon-client.js";
import { Projection, type FeedSession } from "../src/bridge/projection.js";
import type { PrimeEvent } from "../src/events.js";

const totals = (inputTokens: number, outputTokens: number, cost: number) => ({ inputTokens, outputTokens, cost });
const rosterRow = (summary: Record<string, unknown>, status = "idle", agentId = String(summary.sessionId)) => ({
  agentId,
  status,
  summary,
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "projection-"));
  mkdirSync(join(dir, "sessions"));
  const artifacts = join(dir, "session-artifacts", "root");
  mkdirSync(artifacts, { recursive: true });
  mkdirSync(join(artifacts, "harness"));
  writeFileSync(
    join(artifacts, "harness", "harness_state.json"),
    JSON.stringify({ entries: { memory: { a: { title: "A" } } } }),
  );
  const shellReply: { wait?: Promise<void> } = {};
  const emitted: unknown[] = [];
  const commands: string[] = [];
  const listeners: ((frame: Frame) => void)[] = [];
  const daemon = {
    request: async (command: Record<string, unknown>) => {
      commands.push(String(command.type));
      switch (command.type) {
        case "roster_subscribe":
          return {
            roster: [
              rosterRow(
                { sessionId: "root", sessionName: "Root", usage: totals(90, 10, 0.5), totalUsage: totals(90, 10, 0.5) },
                "running",
              ),
            ],
          };
        case "heartbeats_list":
          return { heartbeats: [] };
        case "list_kernel_bash":
          await shellReply.wait;
          return { activities: [{ id: "a", pid: 7, command: "sleep", startedAt: "t", status: "running" }] };
        default:
          return {};
      }
    },
    onFrame: (listener: (frame: Frame) => void) => listeners.push(listener),
    onReconnect: () => undefined,
  } as unknown as DaemonClient;
  const session: FeedSession = {
    claim: { bbThreadId: "thr", providerThreadId: "root", sessionFile: join(dir, "sessions", "s.jsonl") },
    activeId: "act",
    adapter: { kernelShells: () => [{ type: "background.open", taskId: "shell:7", command: "sleep" }] },
  };
  const sessions = [session];
  const deltas: { kind: string; payload: any }[] = [];
  const projection = new Projection(
    daemon,
    () => sessions,
    (_, batch) =>
      deltas.push(
        ...batch.map((d) => ({
          kind: (d as any).extensionKind.replace("provider-prime/", ""),
          payload: (d as any).payload,
        })),
      ),
    (_, events) => emitted.push(...events),
  );
  const last = (kind: string) => deltas.findLast((d) => d.kind === kind)?.payload;
  const push = (frame: Frame) => listeners.forEach((l) => l(frame));
  const sessionEvent = (event: Record<string, unknown>) =>
    projection.onSessionEvent(session, { activeSessionId: "act", event, meta: {} } as unknown as SessionEvent);
  return { projection, session, sessions, shellReply, emitted, deltas, last, push, commands, artifacts, sessionEvent };
}
const usageEvent = (totalTokens: number, contextWindow: number): PrimeEvent => ({
  type: "message.usage",
  runHandle: "r",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens },
  contextWindow,
});

describe("the slices of a session's state", () => {
  it("are all built when the session attaches, from the daemon's answers, the roster and the harness file", async () => {
    const { projection, session, last } = setup();
    projection.begin(session, []);
    await projection.attach(session);
    expect(last("link")).toEqual({ attached: true });
    expect(last("heartbeats")).toEqual({ heartbeats: [] });
    expect(last("harness")).toMatchObject({ titles: { memory: ["A"] }, refinements: 0 });
    expect(last("usage").rows).toMatchObject([
      { id: "root", label: "Root", status: "running", totalTokens: 100, contextPercent: null },
    ]);
  });

  it("follow a busy turn from the frames alone: no daemon request but the heartbeat list a poke asks for", async () => {
    const { projection, session, last, push, commands, sessionEvent } = setup();
    projection.begin(session, [{ id: "sub-1", activeSessionId: "act-1", status: "running" }]);
    await projection.attach(session);
    const asked = commands.length;

    push({
      type: "roster_update",
      changed: [
        rosterRow(
          { sessionId: "root", sessionName: "Root", usage: totals(190, 10, 0.9), totalUsage: totals(290, 20, 1.2) },
          "running",
        ),
        rosterRow(
          {
            sessionId: "c1",
            parentSessionId: "root",
            rlmChildId: "sub-1",
            usage: totals(100, 10, 0.3),
            totalUsage: totals(100, 10, 0.3),
          },
          "running",
          "root#c1",
        ),
      ],
      removed: [],
      resync: false,
    });
    expect(last("usage").rows.map((r: any) => [r.id, r.depth, r.status, r.totalCost])).toEqual([
      ["root", 0, "running", 1.2],
      ["root#c1", 1, "running", 0.3],
    ]);
    sessionEvent({ type: "rlm_child_update", child: { id: "sub-1", activeSessionId: "act-1", status: "error" } });
    expect(last("usage").rows[1].status).toBe("error");

    projection.observe(session, null, [usageEvent(250_000, 1_000_000)]);
    expect(last("usage").rows[0].contextPercent).toBe(25);
    projection.observe(session, "act-1", [usageEvent(50_000, 1_000_000)]);
    expect(last("usage").rows[1].contextPercent).toBe(5);
    projection.observe(session, null, [{ type: "compaction.ended", aborted: false }]);
    expect(last("usage").rows[0].contextPercent).toBeNull();

    expect(commands.slice(asked)).toEqual([]);
    push({ type: "heartbeats_changed" });
    push({ type: "heartbeats_changed" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(commands.slice(asked).filter((c) => c === "heartbeats_list").length).toBeLessThanOrEqual(2);
  });

  it("say the bridge let go when it releases the session, and a shell poll still in flight then does nothing more", async () => {
    vi.useFakeTimers();
    const { projection, session, sessions, shellReply, emitted, last, push } = setup();
    projection.begin(session, []);
    await projection.attach(session);
    emitted.length = 0;
    let finish!: () => void;
    shellReply.wait = new Promise((resolve) => (finish = resolve));
    const polling = projection.pollShells(session);
    projection.release(session);
    sessions.length = 0;
    finish();
    await polling;
    expect(emitted).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    expect(last("link")).toEqual({ attached: false });
    push({ type: "roster_update", changed: [], removed: [], resync: true });
    expect(last("link")).toEqual({ attached: false });
  });
});
