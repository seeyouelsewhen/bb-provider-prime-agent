import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import {
  attachChildThread,
  childRecordChanged,
  childRosterChanged,
  driveChildThread,
  hasChildThread,
  releaseChildThreads,
  releaseSettledDriven,
  REBIND_MARKER,
  type BridgeInternals,
} from "../src/bridge/child-thread.js";
import type { DaemonClient, SessionEvent } from "../src/bridge/daemon-client.js";

const PARENT = "01a2-parent",
  CHILD = "01a2-child";
function fakeBridge(childStatus: string, opts: { streaming?: boolean } = {}) {
  const commands: Record<string, unknown>[] = [],
    notices: unknown[] = [],
    deltas: ThreadDelta[] = [],
    rebinds: string[] = [],
    listeners: ((frame: SessionEvent) => void)[] = [];
  const daemon = {
    async request(command: Record<string, unknown>) {
      commands.push(command);
      switch (command.type) {
        case "attach":
          return {
            activeSessionId: "act1",
            snapshot: {
              state: { isStreaming: opts.streaming === true },
              lastEventSequence: 7,
              messages: [
                { role: "user", content: [{ type: "text", text: "task" }] },
                { role: "assistant", content: [{ type: "text", text: "done" }] },
              ],
            },
          };
        case "get_state":
          return {
            activeSessionId: "act1",
            sessionId: CHILD,
            sessionFile: "/tmp/x.jsonl",
            parentSessionId: PARENT,
            rlmChildId: "sub-1",
          };
        case "get_rlm_children":
          return { children: [{ id: "sub-1", activeSessionId: "act1", status: childStatus }] };
        case "get_connection_state":
          return { isCompacting: false };
        case "cancel_rlm_child":
          return { cancelled: true };
        default:
          return null;
      }
    },
    onSessionEvent: (listener: (frame: SessionEvent) => void) => {
      listeners.push(listener);
      return () => {};
    },
    onFrame: () => () => {},
    hold: () => {},
    async drop(activeSessionId: string) {
      commands.push({ type: "detach", activeSessionId });
    },
  } as unknown as DaemonClient;
  const event = (sequence: number, event: Record<string, unknown>) => {
    for (const listener of listeners)
      listener({
        activeSessionId: "act1",
        event: event as SessionEvent["event"],
        meta: { sequence, cursor: { generation: "gen", sequence } },
      });
  };
  const owed = { working: false };
  const live = { value: "live" as "live" | "gone" | "unknown" };
  const bridge: BridgeInternals & { owed: { working: boolean }; live: typeof live } = {
    owed,
    live,
    working: () => owed.working,
    isLive: async () => live.value,
    daemon,
    rebind: (thread) => rebinds.push(thread),
    notify: (method, params) => notices.push({ method, params }),
    deltas: (_thread, d) => deltas.push(...d),
  };
  return { bridge, commands, notices, deltas, event, rebinds };
}
const options = { permissionMode: "full", envVars: { PRIME_ATTACH_SESSION_ID: "act1" } } as never;
const start = (thread: string) =>
  ({
    id: 1,
    method: "thread/start",
    params: { threadId: thread, cwd: "/", instructionMode: "append", options },
  }) as never;
const turn = (thread: string, id: string, text: string) =>
  ({
    id: 2,
    method: "turn/start",
    params: {
      threadId: thread,
      providerThreadId: CHILD,
      clientRequestId: id,
      input: [{ type: "text", text, mentions: [] }],
      options,
    },
  }) as never;

describe("child thread", () => {
  it("attaches by the marker, answers the durable id as a non-restorable identity and binds the first turn to the replayed transcript", async () => {
    const { bridge, commands, notices, deltas } = fakeBridge("running");
    await expect(attachChildThread(bridge, start("thr_a"))).resolves.toEqual({
      providerThreadId: CHILD,
      sessionRestorable: false,
    });
    expect(commands.map((c) => c.type)).toEqual(["attach", "get_state", "get_session_stats"]);
    expect(notices).toEqual([
      { method: "thread/identity", params: { threadId: "thr_a", providerThreadId: CHILD, sessionRestorable: false } },
    ]);
    expect(deltas.map((d) => d.kind)).toEqual(["session.reset"]);
    await attachChildThread(bridge, turn("thr_a", "req-1", "[marker]"));
    expect(deltas.slice(1).map((d) => d.kind)).toEqual([
      "turn.open",
      "input.accepted",
      "turn.boundary",
      "turn.open",
      "item.open",
      "item.textClose",
      "turn.boundary",
      "turn.open",
      "item.open",
      "item.textClose",
      "turn.boundary",
      "turn.open",
    ]);
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    expect(deltas[2]).toEqual({ kind: "input.accepted", clientRequestId: "req-1", providerTurnId: "marker:7" });
    // The task the subagent was given shows as a quote from its parent, not as a message to this thread.
    expect(JSON.stringify(deltas)).toContain("**Parent**");
    expect(commands.map((c) => c.type)).toEqual(["attach", "get_state", "get_session_stats", "get_rlm_children"]);
  });
  it("a subagent that is idle but still working for its parent shows as a running turn until its record settles", async () => {
    const { bridge, deltas } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_w"));
    await attachChildThread(bridge, turn("thr_w", "req-1", "[marker]"));
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    childRecordChanged(bridge, "sub-1", "running");
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    childRecordChanged(bridge, "sub-1", "done");
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", providerTurnId: "waiting:7", status: "completed" });
  });
  it("a subagent whose record is done but whom the roster shows working is a running turn until the roster says idle", async () => {
    const { bridge, deltas } = fakeBridge("done");
    bridge.owed.working = true;
    await attachChildThread(bridge, start("thr_rel"));
    await attachChildThread(bridge, turn("thr_rel", "req-1", "[marker]"));
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    childRecordChanged(bridge, "sub-1", "done");
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    bridge.owed.working = false;
    childRosterChanged(bridge);
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", providerTurnId: "waiting:7", status: "completed" });
  });
  it("a wake of a parked subagent is its own run; the thread goes back to waiting after it while the roster still says working", async () => {
    const { bridge, deltas, event } = fakeBridge("running");
    bridge.owed.working = true;
    await attachChildThread(bridge, start("thr_p"));
    await attachChildThread(bridge, turn("thr_p", "req-1", "[marker]"));
    event(8, { type: "agent_start" });
    event(9, { type: "agent_end" });
    event(9, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:9" });
    bridge.owed.working = false;
    childRosterChanged(bridge);
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:9" });
    childRecordChanged(bridge, "sub-1", "done");
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", providerTurnId: "waiting:9", status: "completed" });
  });
  it("a thread bound while its subagent is mid-run goes to waiting after that run when the subagent still owes work", async () => {
    const { bridge, deltas, event } = fakeBridge("running", { streaming: true });
    await attachChildThread(bridge, start("thr_mid"));
    await attachChildThread(bridge, turn("thr_mid", "req-1", "[marker]"));
    event(11, { type: "agent_end" });
    event(11, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:11" });
  });
  it("a thread the parent's bridge drives (bb never opened it) shows the owing subagent as waiting, then is let go", async () => {
    const { bridge, deltas } = fakeBridge("running");
    bridge.owed.working = true;
    await driveChildThread(bridge, "thr_d", "act1");
    expect(hasChildThread("sub-1")).toBe(true);
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    bridge.owed.working = false;
    childRecordChanged(bridge, "sub-1", "done");
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", status: "completed" });
    releaseSettledDriven(bridge);
    const before = deltas.length;
    await driveChildThread(bridge, "thr_d", "act1");
    expect(deltas.length).toBeGreaterThan(before);
    childRecordChanged(bridge, "sub-1", "done");
    releaseSettledDriven(bridge);
  });
  it("bb opening a driven thread takes it over instead of failing with already_attached", async () => {
    const { bridge } = fakeBridge("running");
    await driveChildThread(bridge, "thr_t", "act1");
    await expect(attachChildThread(bridge, start("thr_t"))).resolves.toMatchObject({ sessionRestorable: false });
    expect(hasChildThread("sub-1")).toBe(true);
    await attachChildThread(bridge, {
      id: 4,
      method: "thread/discard",
      params: { threadId: "thr_t", providerThreadId: CHILD },
    } as never);
  });
  const stopRequest = (thread: string, intent: "interrupt" | "release", activeTurnId: string | null) =>
    ({
      id: 3,
      method: "thread/stop",
      params: { threadId: thread, providerThreadId: CHILD, intent, activeTurnId },
    }) as never;
  const steerRequest = (thread: string, id: string, text: string, expectedTurnId: string) =>
    ({
      ...(turn(thread, id, text) as { params: object }),
      method: "turn/steer",
      params: { ...(turn(thread, id, text) as { params: object }).params, expectedTurnId },
    }) as never;
  const openTurn = (deltas: ThreadDelta[]) =>
    (deltas.findLast((d) => d.kind === "turn.open") as { providerTurnId: string }).providerTurnId;

  it("a message into a thread whose subagent is running steers it, as the daemon client (the owner), not as its parent, whatever the parent is doing", async () => {
    const { bridge, commands, deltas, event } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_b"));
    await attachChildThread(bridge, turn("thr_b", "req-1", "[marker]"));
    event(8, { type: "agent_start" });
    const run = openTurn(deltas);
    expect(() => attachChildThread(bridge, steerRequest("thr_b", "req-2", "x", "some-old-turn"))).toThrow(
      "prime daemon: stale_turn",
    );
    await expect(attachChildThread(bridge, steerRequest("thr_b", "req-3", "look at B", run))).resolves.toEqual({
      threadId: "thr_b",
    });
    expect(commands.at(-1)).toEqual({
      type: "send_message",
      targetActiveSessionId: "act1",
      message: "look at B",
      deliveryMode: "steer",
    });
    expect(deltas.at(-1)).toEqual({ kind: "input.accepted", clientRequestId: "req-3", providerTurnId: run });
  });

  it("a message into an idle subagent is a follow-up from the owner; the turn it shows ends the waiting turn", async () => {
    const { bridge, commands, deltas } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_c"));
    await attachChildThread(bridge, turn("thr_c", "req-1", "[marker]"));
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    await attachChildThread(bridge, turn("thr_c", "req-2", "hello"));
    expect(commands.at(-1)).toEqual({
      type: "send_message",
      targetActiveSessionId: "act1",
      message: "hello",
      deliveryMode: "follow_up",
    });
    expect(deltas.slice(-3)).toEqual([
      expect.objectContaining({ kind: "turn.boundary", providerTurnId: "waiting:7", status: "completed" }),
      { kind: "turn.open", providerTurnId: "run:req-2" },
      { kind: "input.accepted", clientRequestId: "req-2", providerTurnId: "run:req-2" },
    ]);
  });

  it("Stop interrupts the subagent's current turn (abort and resume_queue) but never cancels or deletes it; the next message attaches it again", async () => {
    const { bridge, commands, deltas, event } = fakeBridge("completed");
    await attachChildThread(bridge, start("thr_stop"));
    await attachChildThread(bridge, turn("thr_stop", "req-1", "[marker]"));
    await attachChildThread(bridge, turn("thr_stop", "req-2", "hello"));
    event(8, { type: "agent_start" });
    commands.length = 0;
    await attachChildThread(bridge, stopRequest("thr_stop", "interrupt", "run:req-2"));
    expect(commands.map((c) => c.type)).toEqual([
      "get_connection_state",
      "abort",
      "wait_for_idle",
      "resume_queue",
      "detach",
    ]);
    expect(commands.map((c) => c.type)).not.toContain("cancel_rlm_child");
    expect(deltas.some((d) => d.kind === "provider.warning")).toBe(true);
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", status: "interrupted" });
    expect(attachChildThread(bridge, turn("thr_stop", "req-3", "x"))).toBeUndefined();
  });

  it("archive, delete, a server move and a Stop of a closed thread only let go of the subagent: nothing is aborted", async () => {
    for (const [intent, live] of [
      ["release", "live"],
      ["interrupt", "gone"],
      ["interrupt", "unknown"],
    ] as const) {
      const { bridge, commands, event } = fakeBridge("completed");
      bridge.live.value = live;
      const thread = `thr_rel_${intent}_${live}`;
      await attachChildThread(bridge, start(thread));
      await attachChildThread(bridge, turn(thread, "req-1", "[marker]"));
      await attachChildThread(bridge, turn(thread, "req-2", "hello"));
      event(8, { type: "agent_start" });
      commands.length = 0;
      await attachChildThread(bridge, stopRequest(thread, intent, "run:req-2"));
      expect(commands.map((c) => c.type)).toEqual(["detach"]);
    }
  });

  it("thread/resume hydrates at once: the first turn is already the parent's message, not a replay of the transcript", async () => {
    const { bridge, commands, deltas } = fakeBridge("completed");
    await expect(
      attachChildThread(bridge, {
        id: 1,
        method: "thread/resume",
        params: { threadId: "thr_d", providerThreadId: CHILD, cwd: "/", instructionMode: "append", options },
      } as never),
    ).resolves.toEqual({ providerThreadId: CHILD, sessionRestorable: false });
    expect(deltas.map((d) => d.kind)).toEqual(["session.reset"]);
    await attachChildThread(bridge, turn("thr_d", "req-1", "hello"));
    expect(commands.map((c) => c.type)).toEqual(["attach", "get_state", "get_session_stats", "attach", "send_message"]);
    expect(deltas.slice(1)).toEqual([
      { kind: "turn.open", providerTurnId: "run:req-1" },
      { kind: "input.accepted", clientRequestId: "req-1", providerTurnId: "run:req-1" },
    ]);
  });
  it("thread/discard only detaches: the subagent and its record stay with the parent", async () => {
    const { bridge, commands } = fakeBridge("completed");
    await attachChildThread(bridge, start("thr_f"));
    await expect(
      attachChildThread(bridge, {
        id: 4,
        method: "thread/discard",
        params: { threadId: "thr_f", providerThreadId: CHILD },
      } as never),
    ).resolves.toEqual({});
    expect(commands.at(-1)).toEqual({ type: "detach", activeSessionId: "act1" });
  });
});

interface Recorded {
  label?: string;
  command?: Record<string, any>;
  response?: { data?: any };
  activeSessionId?: string;
  event?: Record<string, any>;
}
// Recorded by scripts/child-send-live.ts: a parent-origin send_message into a running subagent while the parent sits in rlm.collect.
const recorded: Recorded[] = readFileSync(new URL("./fixtures/child-send-while-running.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));
describe("daemon contract recording: child-send-while-running.jsonl (documentation, not a bridge test)", () => {
  const parent = recorded.find((f) => f.command?.type === "create")!.response!.data.activeSessionId as string;
  const child = recorded.find((f) => f.event?.type === "rlm_child_update")!.event!.child;
  const events = (id: string) => recorded.filter((f) => f.activeSessionId === id).map((f) => f.event!);
  const sent = recorded.findIndex((f) => f.command?.type === "send_message");
  it("a parent-origin send_message into a running child is answered in a second turn and replaces the collect answer", () => {
    expect(recorded[sent]!.command).toMatchObject({
      targetActiveSessionId: child.activeSessionId,
      fromActiveSessionId: parent,
      deliveryMode: "follow_up",
    });
    expect(recorded[sent + 1]!.response!.data.isStreaming).toBe(true);
    const childEnds = events(child.activeSessionId)
      .filter((e) => e.type === "agent_end")
      .map((e) => e.messages.findLast((m: any) => m.role === "assistant").content[0].text);
    expect(childEnds).toEqual(["TASK-DONE", "Sent PROBE-ACK to parent."]);
    const childSecondTurn = recorded.findIndex(
      (f, i) => i > sent && f.activeSessionId === child.activeSessionId && f.event?.type === "agent_start",
    );
    const parentEnd = recorded.findIndex((f) => f.activeSessionId === parent && f.event?.type === "agent_end");
    expect(childSecondTurn).toBeGreaterThan(sent);
    expect(parentEnd).toBeGreaterThan(childSecondTurn);
    const record = recorded.find((f) => f.command?.type === "get_rlm_children")!.response!.data.children[0];
    expect(record).toMatchObject({ id: child.id, status: "done", answerPreview: "Sent PROBE-ACK to parent." });
    expect(recorded.find((f) => f.command?.type === "get_last_assistant_text")!.response!.data.text).toContain(
      "answer_text='Sent PROBE-ACK to parent.'",
    );
  });

  it("a thread this process already hosts is not asked for again by a later attach, and one bb stopped is", async () => {
    const { bridge, rebinds } = fakeBridge("running");
    await driveChildThread(bridge, "thr_once", CHILD);
    await releaseChildThreads(bridge);
    await driveChildThread(bridge, "thr_once", CHILD);
    expect(rebinds).toEqual(["thr_once"]);
    await attachChildThread(bridge, {
      id: 4,
      method: "thread/stop",
      params: { threadId: "thr_once", providerThreadId: CHILD, intent: "release", activeTurnId: null },
    } as never);
    await driveChildThread(bridge, "thr_once", CHILD);
    expect(rebinds).toEqual(["thr_once", "thr_once"]);
  });
  it("a thread bb started or resumed here is never asked for", async () => {
    const { bridge, rebinds } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_bb"));
    await releaseChildThreads(bridge);
    await driveChildThread(bridge, "thr_bb", CHILD);
    expect(rebinds).toEqual([]);
  });
  it("a thread the parent drives is bound by asking bb once; bb's hidden message is answered by the thread and never reaches the subagent", async () => {
    const { bridge, commands, deltas, rebinds } = fakeBridge("running");
    await driveChildThread(bridge, "thr_rb", CHILD);
    expect(rebinds).toEqual(["thr_rb"]);
    // bb answers the request with thread/resume and then the hidden turn
    await attachChildThread(bridge, {
      id: 3,
      method: "thread/resume",
      params: { threadId: "thr_rb", providerThreadId: CHILD, cwd: "/", instructionMode: "append", options },
    } as never);
    commands.length = 0;
    const before = deltas.length;
    await attachChildThread(bridge, turn("thr_rb", "req-rebind", REBIND_MARKER));
    expect(commands.map((c) => c.type)).not.toContain("send_message");
    expect(commands.map((c) => c.type)).not.toContain("prompt");
    expect(deltas.slice(before).map((d) => d.kind)).toContain("input.accepted");
  });
});
