import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient, Frame, SessionEvent } from "../src/bridge/daemon-client.js";
import { Projection, type FeedSession } from "../src/bridge/projection.js";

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
  const projection = new Projection(
    daemon,
    () => sessions,
    (_, events) => emitted.push(...events),
  );
  const push = (frame: Frame) => listeners.forEach((l) => l(frame));
  const sessionEvent = (event: Record<string, unknown>) =>
    projection.onSessionEvent(session, { activeSessionId: "act", event, meta: {} } as unknown as SessionEvent);
  return { projection, session, sessions, shellReply, emitted, push, commands, artifacts, sessionEvent };
}

describe("the projection of a session's subagents", () => {
  it("pushes no state to bb: attaching shows the kernel shells and nothing else", async () => {
    const { projection, session, emitted, commands } = setup();
    projection.begin(session, []);
    await projection.attach(session);
    expect(emitted).toEqual([{ type: "background.open", taskId: "shell:7", command: "sleep" }]);
    expect(commands).not.toContain("heartbeats_list");
  });

  it("holds a finished subagent open while the roster shows it working, and closes it when it is not", async () => {
    const { projection, session, emitted, push, sessionEvent } = setup();
    projection.begin(session, []);
    await projection.attach(session);
    emitted.length = 0;
    const row = (status: string) =>
      rosterRow({ sessionId: "c1", parentSessionId: "root", rlmChildId: "sub-1" }, status, "root#c1");
    push({ type: "roster_update", changed: [row("running")], removed: [], resync: false });
    sessionEvent({ type: "rlm_child_update", child: { id: "sub-1", activeSessionId: "act-1", status: "done" } });
    expect(projection.working("sub-1")).toBe(true);
    push({ type: "roster_update", changed: [row("idle")], removed: [], resync: false });
    expect(emitted).toHaveLength(1);
  });

  it("lets go of the session, and a shell poll still in flight then does nothing more", async () => {
    vi.useFakeTimers();
    const { projection, session, sessions, shellReply, emitted } = setup();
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
  });
});
