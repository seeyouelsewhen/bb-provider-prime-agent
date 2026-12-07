import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import {
  attachChildThread,
  childRecordChanged,
  childRosterChanged,
  driveChildThread,
  hasChildThread,
  releaseChildThreads,
  releaseSettledDriven,
  childThreadStates,
  takeChildThread,
  drivenChildrenBusy,
  REBIND_MARKER,
  type BridgeInternals,
} from "../src/bridge/child-thread.js";
import type { DaemonClient, SessionEvent } from "../src/bridge/daemon-client.js";

const registry = vi.hoisted(() => new Map<string, { socket: string; threadId: string }>());
const registration = vi.hoisted(() => ({ fail: false }));
vi.mock("../src/bb-session-registry.js", () => ({
  registerBbSession: (id: string, entry: { socket: string; threadId: string }) => {
    if (registration.fail) throw new Error("registry unavailable");
    registry.set(id, entry);
    return () => registry.get(id) === entry && registry.delete(id);
  },
}));

const PARENT = "01a2-parent",
  CHILD = "01a2-child";
function fakeBridge(childStatus: string, opts: { streaming?: boolean } = {}) {
  const commands: Record<string, unknown>[] = [],
    notices: unknown[] = [],
    deltas: ThreadDelta[] = [],
    rebinds: string[] = [],
    forwarded: Record<string, unknown>[] = [],
    gate = { current: Promise.resolve() },
    synced: { thread: string; model: string; level: string | undefined }[] = [],
    listeners: ((frame: SessionEvent) => void)[] = [];
  const daemon = {
    async request(command: Record<string, unknown>) {
      commands.push(command);
      switch (command.type) {
        case "attach":
          return {
            activeSessionId: "act1",
            snapshot: {
              state: {
                isStreaming: opts.streaming === true,
                model: { provider: "anthropic", id: "claude-haiku-5-5" },
                thinkingLevel: "medium",
              },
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
          return { children: [{ id: "sub-1", activeSessionId: "act1", status: record.status }] };
        case "get_connection_state":
          return { isCompacting: false };
        case "cancel_rlm_child":
          return { cancelled: true };
        case "get_commands":
          return {
            commands: [
              {
                name: "skill:fixture-search",
                sourceInfo: {
                  path: new URL("./fixtures/skills/fixture-search/SKILL.md", import.meta.url).pathname,
                  source: "user",
                },
              },
              { name: "skill:own-builtin", sourceInfo: { source: "builtin" } },
            ],
          };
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
  const record = { status: childStatus };
  const live = { value: "live" as "live" | "gone" | "unknown" };
  const bridge: BridgeInternals & { owed: { working: boolean }; live: typeof live; record: { status: string } } = {
    record,
    owed,
    live,
    working: () => owed.working,
    isLive: async () => live.value,
    daemon,
    rebind: (thread) => rebinds.push(thread),
    notify: (method, params) => notices.push({ method, params }),
    deltas: (_thread, d) => deltas.push(...d),
    forwardTool: async (call) => (forwarded.push(call), await gate.current, { content: "tool ran" }),
    dropToolCalls: () => {},
    trackRoster: () => {},
    syncThreadModel: (thread, model, level) => void synced.push({ thread, model, level }),
  };
  return { bridge, commands, notices, deltas, event, rebinds, forwarded, gate, synced };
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
  it.each(["unix", "windows"])("rolls back a %s transport registration failure and permits retry", async (platform) => {
    const { bridge, commands } = fakeBridge("running");
    await releaseChildThreads(bridge);
    const unsubscribe = vi.fn();
    vi.spyOn(bridge.daemon, "onSessionEvent").mockReturnValue(unsubscribe);
    const frameUnsubscribe = vi.fn();
    vi.spyOn(bridge.daemon, "onFrame").mockReturnValue(frameUnsubscribe);
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    if (platform === "windows") Object.defineProperty(process, "platform", { value: "win32" });
    try {
      registration.fail = true;
      await expect(attachChildThread(bridge, start(`thr_failure_${platform}`))).rejects.toThrow("registry unavailable");
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(frameUnsubscribe).toHaveBeenCalledOnce();
      expect(commands).toContainEqual({ type: "detach", activeSessionId: "act1" });
      expect(hasChildThread("sub-1")).toBe(false);
      registration.fail = false;
      await expect(attachChildThread(bridge, start(`thr_failure_${platform}`))).resolves.toMatchObject({
        providerThreadId: CHILD,
      });
    } finally {
      registration.fail = false;
      await releaseChildThreads(bridge);
      Object.defineProperty(process, "platform", original);
    }
  });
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
  it("closes a child turn after a busy end snapshot and silent daemon idle", async () => {
    const { bridge, deltas, event } = fakeBridge("done");
    await attachChildThread(bridge, start("thr_silent_end"));
    await attachChildThread(bridge, turn("thr_silent_end", "req-1", "[marker]"));
    let reads = 0;
    const rpc = vi.spyOn(bridge.daemon, "request").mockImplementation(async ({ type }) => {
      if (type === "get_state") return { isStreaming: ++reads === 1 };
      return undefined;
    });
    event(8, { type: "agent_start" });
    event(9, { type: "agent_end" });
    await vi.waitFor(() => expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", status: "completed" }));
    expect(reads).toBe(2);
    expect(rpc.mock.calls.filter(([cmd]) => cmd.type === "wait_for_idle")).toEqual([
      [{ type: "wait_for_idle", activeSessionId: "act1", timeoutMs: 5000 }],
    ]);
    await releaseChildThreads(bridge);
  });
  it("a wake of a parked subagent is its own run; the thread goes back to waiting after it while the roster still says working", async () => {
    const { bridge, deltas, event } = fakeBridge("running");
    bridge.owed.working = true;
    await attachChildThread(bridge, start("thr_p"));
    await attachChildThread(bridge, turn("thr_p", "req-1", "[marker]"));
    event(8, { type: "agent_start" });
    event(9, { type: "agent_end" });
    event(9, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
    await vi.waitFor(() => expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:9" }));
    bridge.owed.working = false;
    childRosterChanged(bridge);
    await vi.waitFor(() => expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:9" }));
    childRecordChanged(bridge, "sub-1", "done");
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", providerTurnId: "waiting:9", status: "completed" });
  });
  it("a thread bound while its subagent is mid-run goes to waiting after that run when the subagent still owes work", async () => {
    const { bridge, deltas, event } = fakeBridge("running", { streaming: true });
    await attachChildThread(bridge, start("thr_mid"));
    await attachChildThread(bridge, turn("thr_mid", "req-1", "[marker]"));
    event(11, { type: "agent_end" });
    event(11, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
    await vi.waitFor(() => expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:11" }));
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
    releaseSettledDriven();
    const before = deltas.length;
    await driveChildThread(bridge, "thr_d", "act1");
    expect(deltas.length).toBeGreaterThan(before);
    childRecordChanged(bridge, "sub-1", "done");
    releaseSettledDriven();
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

  it("a message into a thread whose subagent is running steers it as a user message (not an agent message from a client id), whatever the parent is doing", async () => {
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
    expect(commands.at(-1)).toEqual({ type: "steer", activeSessionId: "act1", message: "look at B", images: [] });
    expect(deltas.at(-1)).toEqual({ kind: "input.accepted", clientRequestId: "req-3", providerTurnId: run });
  });

  it("a message into an idle subagent is a user prompt; the turn it shows ends the waiting turn", async () => {
    const { bridge, commands, deltas } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_c"));
    await attachChildThread(bridge, turn("thr_c", "req-1", "[marker]"));
    expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    await attachChildThread(bridge, turn("thr_c", "req-2", "hello"));
    expect(commands.at(-1)).toEqual({
      type: "prompt",
      activeSessionId: "act1",
      message: "hello",
      images: [],
      streamingBehavior: "followUp",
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
    expect(commands.map((c) => c.type)).toEqual(["attach", "get_state", "get_session_stats", "attach", "prompt"]);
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

/** What the kernel's `bb` module does: one request on the session's socket. */
const kernel = (id: string, method: string, params: object = {}): Promise<{ result?: unknown; error?: string }> =>
  new Promise((resolve, reject) => {
    const entry = registry.get(id);
    if (!entry) return reject(new Error("no registry entry"));
    const socket = createConnection(entry.socket);
    let data = "";
    socket.on("data", (chunk) => (data += chunk));
    socket.on("end", () => resolve(JSON.parse(data)));
    socket.on("error", reject);
    socket.write(JSON.stringify({ method, params }) + "\n");
  });
const TOOL = { name: "browse", description: "Open a page", inputSchema: { type: "object" } };

describe("bb tools in a subagent", () => {
  it("a thread bb starts serves the tools it was given on the subagent's own socket, shows each call in the subagent's thread and sends it under that thread", async () => {
    const { bridge, deltas, forwarded } = fakeBridge("running");
    await attachChildThread(bridge, {
      id: 1,
      method: "thread/start",
      params: { threadId: "thr_tools", cwd: "/", instructionMode: "append", options, dynamicTools: [TOOL] },
    } as never);
    expect(registry.get(CHILD)?.threadId).toBe("thr_tools");
    expect(await kernel(CHILD, "tools")).toEqual({ result: [TOOL] });
    expect(await kernel(CHILD, "call", { name: "browse", args: { url: "x" } })).toEqual({ result: "tool ran" });
    expect(forwarded).toMatchObject([
      { toolName: "browse", arguments: { url: "x" }, providerThreadId: CHILD, threadId: "thr_tools" },
    ]);
    expect(deltas.filter((d) => d.kind === "item.open" || d.kind === "item.close")).toHaveLength(2);
    await releaseChildThreads(bridge);
    await vi.waitFor(() => expect(registry.has(CHILD)).toBe(false));
  });

  it("refuses a question to the user and says to ask the parent", async () => {
    const { bridge } = fakeBridge("running");
    await attachChildThread(bridge, {
      id: 1,
      method: "thread/start",
      params: { threadId: "thr_ask", cwd: "/", instructionMode: "append", options, dynamicTools: [TOOL] },
    } as never);
    expect(await kernel(CHILD, "ask_user", { question: "ok?" })).toEqual({
      error: expect.stringContaining("send your question to your parent"),
    });
    await releaseChildThreads(bridge);
  });

  it("a thread the parent drives asks bb to bind it on the first call, once, and answers when bb's resume brings the tools", async () => {
    const { bridge, rebinds } = fakeBridge("running");
    await driveChildThread(bridge, "thr_late", CHILD);
    expect(registry.get(CHILD)?.threadId).toBe("thr_late");
    const first = kernel(CHILD, "tools");
    await vi.waitFor(() => expect(rebinds).toEqual(["thr_late"]));
    const second = kernel(CHILD, "call", { name: "browse" });
    await attachChildThread(bridge, {
      id: 3,
      method: "thread/resume",
      params: {
        threadId: "thr_late",
        providerThreadId: CHILD,
        cwd: "/",
        instructionMode: "append",
        options,
        dynamicTools: [TOOL],
      },
    } as never);
    expect(await first).toEqual({ result: [TOOL] });
    expect(await second).toEqual({ result: "tool ran" });
    expect(rebinds).toEqual(["thr_late"]);
    expect(registry.get(CHILD)?.threadId).toBe("thr_late");
    await releaseChildThreads(bridge);
  });

  it("a thread with a bb call in flight is not idle, so neither it nor its parent moves to a newer build", async () => {
    const { bridge, gate } = fakeBridge("running");
    let release!: () => void;
    gate.current = new Promise<void>((resolve) => (release = resolve));
    await attachChildThread(bridge, {
      id: 1,
      method: "thread/resume",
      params: {
        threadId: "thr_move",
        providerThreadId: CHILD,
        cwd: "/",
        instructionMode: "append",
        options,
        dynamicTools: [TOOL],
      },
    } as never);
    expect(childThreadStates(bridge)).toEqual([{ thread: "thr_move", idle: true }]);
    const call = kernel(CHILD, "call", { name: "browse" });
    await vi.waitFor(() => expect(childThreadStates(bridge)).toEqual([{ thread: "thr_move", idle: false }]));
    expect(await takeChildThread(bridge, "thr_move")).toBeUndefined();
    release();
    await call;
    expect(childThreadStates(bridge)).toEqual([{ thread: "thr_move", idle: true }]);
    await releaseChildThreads(bridge);
  });

  it("a driven subagent thread in the middle of a run keeps its parent from moving", async () => {
    const { bridge, event } = fakeBridge("running");
    await driveChildThread(bridge, "thr_drv", CHILD);
    expect(drivenChildrenBusy(PARENT)).toBe(false);
    event(20, { type: "agent_start" });
    expect(drivenChildrenBusy(PARENT)).toBe(true);
    expect(drivenChildrenBusy("another-parent")).toBe(false);
    event(21, { type: "agent_end" });
    event(21, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
    await vi.waitFor(() => expect(drivenChildrenBusy(PARENT)).toBe(false));
    await releaseChildThreads(bridge);
  });

  it("a newer build running beside an older one does not drive a thread the older one holds (every event would show twice)", async () => {
    const older = fakeBridge("running");
    await attachChildThread(older.bridge, {
      id: 1,
      method: "thread/resume",
      params: { threadId: "thr_two", providerThreadId: CHILD, cwd: "/", instructionMode: "append", options },
    } as never);
    vi.resetModules();
    const newer = await import("../src/bridge/child-thread.js");
    const second = fakeBridge("running");
    await newer.driveChildThread(second.bridge, "thr_two", CHILD);
    expect(second.commands).toEqual([]);
    await releaseChildThreads(older.bridge);
    await newer.driveChildThread(second.bridge, "thr_two", CHILD);
    expect(second.commands.map((c) => c.type)).toContain("attach");
    await newer.releaseChildThreads(second.bridge);
  });

  it("a child thread whose subagent still owes its parent work (a background cell) is not idle, so it does not move and orphan the running row", async () => {
    const { bridge } = fakeBridge("running");
    await attachChildThread(bridge, {
      id: 1,
      method: "thread/resume",
      params: { threadId: "thr_owes", providerThreadId: CHILD, cwd: "/", instructionMode: "append", options },
    } as never);
    bridge.owed.working = true;
    expect(childThreadStates(bridge)).toEqual([{ thread: "thr_owes", idle: false }]);
    expect(await takeChildThread(bridge, "thr_owes")).toBeUndefined();
    bridge.owed.working = false;
    expect(childThreadStates(bridge)).toEqual([{ thread: "thr_owes", idle: true }]);
    await releaseChildThreads(bridge);
  });

  it("a child that stays on an older logic hears its record settle from the newer logic that has the parent", async () => {
    const older = fakeBridge("running");
    await attachChildThread(older.bridge, start("thr_old"));
    await attachChildThread(older.bridge, turn("thr_old", "req-1", "[marker]"));
    expect(older.deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
    vi.resetModules();
    const newer = await import("../src/bridge/child-thread.js");
    const second = fakeBridge("running");
    newer.childRecordChanged(second.bridge, "sub-1", "done");
    expect(older.deltas.at(-1)).toMatchObject({
      kind: "turn.boundary",
      providerTurnId: "waiting:7",
      status: "completed",
    });
    await releaseChildThreads(older.bridge);
  });

  it("a logic that closes leaves the shared peers, and a thread attached later joins them again", async () => {
    const peers = (globalThis as unknown as { __primeChildPeers: Set<unknown> }).__primeChildPeers;
    const { bridge } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_peer"));
    const joined = peers.size;
    await releaseChildThreads(bridge);
    expect(peers.size).toBe(joined - 1);
    await attachChildThread(bridge, start("thr_peer"));
    expect(peers.size).toBe(joined);
    await releaseChildThreads(bridge);
  });

  it("a subagent's kernel reports skill calls: its skills are read once, and each call is a row in the subagent's thread", async () => {
    const { bridge, commands, deltas } = fakeBridge("running");
    await attachChildThread(bridge, {
      id: 1,
      method: "thread/start",
      params: { threadId: "thr_sk", cwd: "/", instructionMode: "append", options, dynamicTools: [TOOL] },
    } as never);
    expect(await kernel(CHILD, "skills")).toEqual({
      result: { fixture_search: new URL("./fixtures/skills/fixture-search", import.meta.url).pathname },
    });
    expect(await kernel(CHILD, "skills")).toEqual({
      result: { fixture_search: new URL("./fixtures/skills/fixture-search", import.meta.url).pathname },
    });
    expect(commands.filter((c) => c.type === "get_commands")).toHaveLength(1);
    await kernel(CHILD, "skill_call", {
      id: "5:1",
      phase: "start",
      skill: "fixture_search",
      fn: "search",
      args: { query: "q" },
    });
    await kernel(CHILD, "skill_call", { id: "5:1", phase: "end", skill: "fixture_search", fn: "search", result: "r" });
    expect(deltas.filter((d) => d.kind === "item.open" && d.item.type === "webSearch")).toHaveLength(1);
    expect(deltas.some((d) => d.kind === "item.close" && "key" in d && d.key.providerItemId === "skill:5:1")).toBe(
      true,
    );
    await releaseChildThreads(bridge);
  });

  describe("the thread's model picker", () => {
    const KID = JSON.stringify(["anthropic", "claude-haiku-5-5"]);
    const pickerTurn = (thread: string, id: string, options: Record<string, unknown>) =>
      ({
        id: 2,
        method: "turn/start",
        params: {
          threadId: thread,
          providerThreadId: CHILD,
          clientRequestId: id,
          input: [{ type: "text", text: "hello", mentions: [] }],
          options: { ...(options as object) },
        },
      }) as never;
    it("shows the model and thinking level the subagent session runs, whatever the parent runs", async () => {
      const { bridge, synced } = fakeBridge("done");
      await attachChildThread(bridge, start("thr_m1"));
      expect(synced).toEqual([{ thread: "thr_m1", model: KID, level: "medium" }]);
      await releaseChildThreads(bridge);
    });
    it("follows the session when it replies from another model, and says nothing while the model is the same", async () => {
      const { bridge, synced, event } = fakeBridge("running");
      await attachChildThread(bridge, start("thr_m2"));
      const reply = (provider: string, model: string, n: number) => {
        event(n, { type: "message_start", message: { role: "assistant", content: [] } });
        event(n, {
          type: "message_end",
          message: { role: "assistant", provider, model, content: [{ type: "text", text: "hi" }], stopReason: "stop" },
        });
      };
      event(5, { type: "agent_start" });
      reply("anthropic", "claude-haiku-5-5", 6);
      expect(synced).toHaveLength(1);
      reply("anthropic", "claude-fable-5-2", 7);
      expect(synced.at(-1)).toMatchObject({
        thread: "thr_m2",
        model: JSON.stringify(["anthropic", "claude-fable-5-2"]),
      });
      await releaseChildThreads(bridge);
    });
    it("keeps a model the user picked: a reply from the model the session had before is not a change, and the next turn with the pick changes nothing", async () => {
      const { bridge, synced, event, commands } = fakeBridge("running");
      await attachChildThread(bridge, start("thr_m4"));
      await attachChildThread(bridge, {
        id: 2,
        method: "turn/start",
        params: { threadId: "thr_m4", providerThreadId: CHILD, clientRequestId: "req-0", input: [], options },
      } as never);
      const opus = JSON.stringify(["anthropic", "claude-opus-4-1"]);
      await attachChildThread(bridge, {
        id: 3,
        method: "turn/start",
        params: {
          threadId: "thr_m4",
          providerThreadId: CHILD,
          clientRequestId: "req-1",
          input: [{ type: "text", text: "hi", mentions: [] }],
          options: { model: opus },
        },
      } as never);
      const reply = (model: string, n: number) => {
        event(n, { type: "message_start", message: { role: "assistant", content: [] } });
        event(n, {
          type: "message_end",
          message: { role: "assistant", provider: "anthropic", model, content: [], stopReason: "stop" },
        });
      };
      event(5, { type: "agent_start" });
      const before = synced.length;
      // a message that was already queued is answered by the model the session had: not a change
      reply("claude-haiku-5-5", 6);
      expect(synced).toHaveLength(before);
      // the session then answers from the picked model: the picker already shows it
      reply("claude-opus-4-1", 7);
      expect(synced).toHaveLength(before);
      commands.length = 0;
      await attachChildThread(bridge, {
        id: 4,
        method: "turn/start",
        params: {
          threadId: "thr_m4",
          providerThreadId: CHILD,
          clientRequestId: "req-2",
          input: [{ type: "text", text: "again", mentions: [] }],
          options: { model: opus },
        },
      } as never);
      expect(commands.filter((c) => c.type === "set_model")).toEqual([]);
      await releaseChildThreads(bridge);
    });
    it("applies a model or level chosen in the thread's selector to the subagent session, but not what bb sends with the spawn marker or an unchanged picker", async () => {
      const { bridge, commands } = fakeBridge("done");
      await attachChildThread(bridge, start("thr_m3"));
      // the marker turn carries the parent's model: it must not change the subagent
      await attachChildThread(
        bridge,
        pickerTurn("thr_m3", "req-0", { model: JSON.stringify(["anthropic", "claude-opus-4-1"]) }),
      );
      expect(commands.filter((c) => c.type === "set_model")).toEqual([]);
      commands.length = 0;
      await attachChildThread(bridge, pickerTurn("thr_m3", "req-1", { model: KID, reasoningLevel: "medium" }));
      expect(commands.filter((c) => c.type === "set_model" || c.type === "set_thinking_level")).toEqual([]);
      const chosen = JSON.stringify(["anthropic", "claude-opus-4-1"]);
      await attachChildThread(bridge, pickerTurn("thr_m3", "req-2", { model: chosen, reasoningLevel: "high" }));
      expect(commands.filter((c) => c.type === "set_model" || c.type === "set_thinking_level")).toEqual([
        { type: "set_model", activeSessionId: "act1", provider: "anthropic", modelId: "claude-opus-4-1" },
        { type: "set_thinking_level", activeSessionId: "act1", level: "high" },
      ]);
      // the same choice again changes nothing
      commands.length = 0;
      await attachChildThread(bridge, pickerTurn("thr_m3", "req-3", { model: chosen, reasoningLevel: "high" }));
      expect(commands.filter((c) => c.type === "set_model")).toEqual([]);
      await releaseChildThreads(bridge);
    });
  });

  describe("a child thread served by a process that holds no parent session", () => {
    // Nothing pushes the parent's record to such a process: the thread reads it when it decides.
    it("does not start waiting again after a wake when the parent's record is done now (a stale 'running' kept such threads open for ever)", async () => {
      const { bridge, deltas, event } = fakeBridge("running");
      await attachChildThread(bridge, start("thr_np1"));
      await attachChildThread(bridge, turn("thr_np1", "req-1", "[marker]"));
      expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
      // the subagent works again (a wake), then finishes; the parent's record settled meanwhile
      event(8, { type: "agent_start" });
      bridge.record.status = "done";
      event(9, { type: "agent_end" });
      event(9, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
      await vi.waitFor(() => expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(deltas.filter((d) => d.kind === "turn.open").at(-1)).not.toEqual({
        kind: "turn.open",
        providerTurnId: "waiting:9",
      });
      expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", status: "completed" });
    });
    it("ends its waiting turn when the roster says the subagent went idle and the record, read again, is done", async () => {
      const { bridge, deltas } = fakeBridge("running");
      bridge.owed.working = true;
      await attachChildThread(bridge, start("thr_np2"));
      await attachChildThread(bridge, turn("thr_np2", "req-1", "[marker]"));
      childRosterChanged(bridge);
      expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:7" });
      bridge.owed.working = false;
      bridge.record.status = "done";
      childRosterChanged(bridge);
      await vi.waitFor(() =>
        expect(deltas.at(-1)).toMatchObject({
          kind: "turn.boundary",
          providerTurnId: "waiting:7",
          status: "completed",
        }),
      );
    });

    it("ends its waiting turn on a later roster change when the record read running at the run's end and flipped a moment later (the subagent was already idle: no working-to-idle change)", async () => {
      const { bridge, deltas, event } = fakeBridge("running");
      await attachChildThread(bridge, start("thr_np3"));
      await attachChildThread(bridge, turn("thr_np3", "req-1", "[marker]"));
      event(8, { type: "agent_start" });
      event(9, { type: "agent_end" });
      event(9, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
      // the run ended and the record still says running: the thread waits again
      await vi.waitFor(() => expect(deltas.at(-1)).toEqual({ kind: "turn.open", providerTurnId: "waiting:9" }));
      // the daemon flips the record; the roster changes for the parent (it wakes after the report)
      bridge.record.status = "done";
      childRosterChanged(bridge);
      await vi.waitFor(() =>
        expect(deltas.at(-1)).toMatchObject({
          kind: "turn.boundary",
          providerTurnId: "waiting:9",
          status: "completed",
        }),
      );
    });
  });

  it("the daemon's report of the owner's message (a user message) is not shown a second time, once per message", async () => {
    const { bridge, deltas, event } = fakeBridge("running");
    await attachChildThread(bridge, start("thr_echo"));
    await attachChildThread(bridge, turn("thr_echo", "req-1", "[marker]"));
    event(8, { type: "agent_start" });
    const run = (deltas.findLast((d) => d.kind === "turn.open") as { providerTurnId: string }).providerTurnId;
    await attachChildThread(bridge, {
      id: 5,
      method: "turn/steer",
      params: {
        ...(turn("thr_echo", "req-2", "look  at\nB") as { params: object }).params,
        expectedTurnId: run,
      },
    } as never);
    const before = deltas.length;
    event(9, { type: "message_start", message: { role: "user", content: [{ type: "text", text: "look at B" }] } });
    expect(JSON.stringify(deltas.slice(before))).not.toContain("look at B");
  });
});
