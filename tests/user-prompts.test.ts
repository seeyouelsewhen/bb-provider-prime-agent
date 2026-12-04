import { describe, expect, it } from "vitest";
import { DaemonEventAdapter, stateIsIdle } from "../src/bridge/daemon-events.js";
import type { SessionEvent } from "../src/bridge/daemon-client.js";
import type { TranscriptMessage } from "../src/daemon-schemas.js";
import { PrimeEventTranslator } from "../src/delta-translation.js";

const frame = (sequence: number, event: Record<string, unknown>): SessionEvent =>
  ({
    type: "session_event",
    activeSessionId: "a",
    event,
    meta: { sequence, cursor: { generation: "g", sequence } },
  }) as never;
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as TranscriptMessage;
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as TranscriptMessage;
const kinds = (events: ReturnType<DaemonEventAdapter["replay"]>) => {
  const translator = new PrimeEventTranslator();
  return events
    .flatMap((e) => translator.translate(e))
    .map((d) => (d.kind === "input.provider" ? `user:${d.text}` : d.kind === "turn.open" ? "turn" : d.kind));
};

describe("user prompts of a session another client wrote", () => {
  it("cuts the transcript into one turn per prompt, with the prompt that started it", () => {
    const segments = new DaemonEventAdapter().segments(
      [user("first"), assistant("one"), user("second"), assistant("two")],
      "attach:0",
    );
    expect(segments.map((s) => s.prompt)).toEqual(["first", "second"]);
    const translator = new PrimeEventTranslator();
    const sent = [{ type: "run.started" as const, runHandle: segments[0]!.run }, ...segments[0]!.events].flatMap((e) =>
      translator.translate(e),
    );
    expect(JSON.stringify(sent)).toContain("one");
    expect(JSON.stringify(sent)).not.toContain("first");
  });

  it("a prompt without an answer is a turn of its own, and a compaction summary is a marker between turns", () => {
    const adapter = new DaemonEventAdapter();
    const segments = adapter.segments(
      [
        user("old"),
        assistant("before"),
        { role: "compactionSummary", summary: "what happened", tokensBefore: 593500 } as unknown as TranscriptMessage,
        user("asked"),
        user("again"),
        assistant("after"),
      ],
      "attach:0",
    );
    expect(segments.map((s) => (s.compaction ? "compaction" : s.prompt))).toEqual([
      "old",
      "compaction",
      "asked",
      "again",
    ]);
    expect(segments[2]!.events).toEqual([]);
    const translator = new PrimeEventTranslator();
    expect(JSON.stringify(adapter.quoted(segments).flatMap((e) => translator.translate(e)))).toContain(
      "Compacted from 593500 tokens",
    );
  });

  it("quoted() shows each prompt as a quote in a turn without a provider turn id", () => {
    const adapter = new DaemonEventAdapter();
    const translator = new PrimeEventTranslator();
    const sent = adapter
      .quoted(adapter.segments([user("first"), assistant("one")], "attach:0"))
      .flatMap((e) => translator.translate(e));
    expect(JSON.stringify(sent)).toContain("**You**\\n\\n> first");
    const opens = sent.filter((d) => d.kind === "turn.open");
    expect(opens).toHaveLength(2);
    for (const open of opens) expect(open).not.toHaveProperty("providerTurnId");
  });

  it("without the users option (children) it stays one run with no user rows", () => {
    const events = new DaemonEventAdapter().replay([user("task"), assistant("done")], "attach:0");
    expect(kinds(events).filter((k) => k.startsWith("user:"))).toEqual([]);
  });

  it("a prompt typed in the TUI opens the turn, then asks bb to show it as the user's message; one bb sent does not repeat", () => {
    const prompt = (sequence: number, text: string) =>
      frame(sequence, { type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
    const tui = new DaemonEventAdapter();
    const seen = [frame(1, { type: "agent_start" }), prompt(2, "from the TUI")].flatMap((f) => tui.apply(f));
    expect(seen.map((e) => e.type)).toEqual(["run.started", "user.message"]);
    expect(seen[1]).toMatchObject({ text: "from the TUI" });

    const bb = new DaemonEventAdapter();
    bb.expectRun("run:creq");
    const echoed = [frame(1, { type: "agent_start" }), prompt(2, "from bb")].flatMap((f) => bb.apply(f));
    expect(echoed.some((e) => e.type === "user.message")).toBe(false);
  });

  it("a compaction another client starts while no turn is open is a run of its own, closed when the compaction ends", () => {
    const adapter = new DaemonEventAdapter();
    const seen = [
      frame(1, { type: "compaction_start", reason: "manual" }),
      frame(2, { type: "compaction_end", aborted: false, result: { summary: "S", tokensBefore: 7 } }),
    ].flatMap((f) => adapter.apply(f));
    expect(seen.map((e) => e.type)).toEqual(["run.started", "compaction.started", "compaction.ended", "run.completed"]);
    const translator = new PrimeEventTranslator();
    const sent = seen.flatMap((e) => translator.translate(e));
    expect(sent.map((d) => d.kind)).toEqual([
      "turn.open",
      "item.open",
      "item.close",
      "context.compacted",
      "turn.boundary",
    ]);
    expect(adapter.activeRun).toBeUndefined();
  });

  it("another client's turn opens in bb when the daemon's turn starts, not when its first row arrives", () => {
    const adapter = new DaemonEventAdapter();
    expect(adapter.apply(frame(1, { type: "agent_start" })).map((e) => e.type)).toEqual(["run.started"]);
    expect(adapter.apply(frame(2, { type: "agent_end" })).map((e) => e.type)).toEqual(["run.completed"]);
  });

  it("with the start held, a prompt that began the turn is reported before the run opens; a turn without one opens at its next frame", () => {
    const adapter = Object.assign(new DaemonEventAdapter(), { holdForeignStart: true });
    const prompt = frame(2, {
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    expect(adapter.apply(frame(1, { type: "agent_start" }))).toEqual([]);
    expect(adapter.apply(prompt).map((e) => e.type)).toEqual(["user.message"]);
    expect(adapter.awaitingEcho).toBe(true);
    expect(adapter.startRun().map((e) => e.type)).toEqual(["run.started"]);
    expect(adapter.awaitingEcho).toBe(false);
    const quiet = Object.assign(new DaemonEventAdapter(), { holdForeignStart: true });
    quiet.apply(frame(1, { type: "agent_start" }));
    expect(
      quiet.apply(frame(2, { type: "message_start", message: { role: "assistant", content: [] } })).map((e) => e.type),
    ).toEqual(["run.started"]);
  });

  it("a run the daemon ends to take a steer and restarts at once stays one run; one that is not restarted closes", () => {
    const adapter = Object.assign(new DaemonEventAdapter(), { holdForeignStart: true });
    adapter.apply(frame(1, { type: "agent_start" }));
    adapter.apply(frame(2, { type: "message_start", message: { role: "assistant", content: [] } }));
    adapter.startRun();
    expect(adapter.apply(frame(3, { type: "agent_end" }))).toEqual([]);
    expect(adapter.pendingEnd).toBe(true);
    // an update that says a turn is preparing keeps it held; one that says nothing follows would end it
    adapter.apply(frame(3, { type: "session_action_update", actions: { queuedCount: 0, active: { kind: "turn" } } }));
    expect(adapter.pendingEnd).toBe(true);
    expect(adapter.apply(frame(4, { type: "agent_start" }))).toEqual([]);
    expect(adapter.activeRun).toBeDefined();
    adapter.apply(frame(5, { type: "agent_end", aborted: true }));
    expect(
      adapter.apply(
        frame(6, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } }),
      ),
    ).toMatchObject([{ type: "run.completed", status: "interrupted" }]);
    expect(adapter.activeRun).toBeUndefined();
  });

  it("for a subagent the task its parent gave is the prompt of its first turn", () => {
    const adapter = Object.assign(new DaemonEventAdapter(), { speaker: "Parent" });
    const task = {
      role: "custom",
      customType: "agent_message",
      content: "[task from parent]\n\nDo it.",
    } as unknown as TranscriptMessage;
    const segments = adapter.segments([task, assistant("done")], "h");
    expect(segments.map((s) => s.prompt)).toEqual(["Do it."]);
    expect(new DaemonEventAdapter().segments([task, assistant("done")], "h").map((s) => s.prompt)).toEqual([undefined]);
  });

  it("a tool call still running at attach is left out of the history and opened in the live run under its own name", () => {
    const call = { type: "toolCall", id: "t1", name: "python_repl", arguments: { code: "sleep(5)" } };
    const messages = [user("go"), { role: "assistant", content: [call] }] as unknown as TranscriptMessage[];
    const adapter = Object.assign(new DaemonEventAdapter(), { skipUnfinished: true });
    expect(adapter.segments(messages, "h").flatMap((s) => s.events)).toEqual([]);
    expect(adapter.inFlight(messages, "attach:1")).toEqual([
      { type: "tool.open", runHandle: "attach:1", callId: "t1", name: "python_repl", args: { code: "sleep(5)" } },
    ]);
    adapter.hydrate({ isStreaming: true } as never, "attach:1");
    const closed = adapter.apply(frame(2, { type: "tool_execution_end", toolCallId: "t1", result: { content: [] } }));
    expect(closed).toMatchObject([{ type: "tool.close", callId: "t1", name: "python_repl" }]);
  });

  it("a cell parked while it waits for the user's answer opens no background task", () => {
    const adapter = new DaemonEventAdapter();
    adapter.apply(frame(1, { type: "agent_start" }));
    const code = 'a = await bb.ask_form([{"id": "db", "prompt": "Which?", "header": "Database"}])';
    adapter.apply(
      frame(2, { type: "tool_execution_start", toolCallId: "c1", toolName: "python_repl", args: { code } }),
    );
    const closed = adapter.apply(
      frame(3, {
        type: "tool_execution_end",
        toolCallId: "c1",
        result: { content: [{ type: "text", text: "auto-backgrounded (cell abc)" }] },
      }),
    );
    expect(closed.some((e) => e.type === "background.open")).toBe(false);
  });
});

describe("a held run end and the daemon's state", () => {
  const idle = { isStreaming: false, sessionActions: { queuedCount: 0, steering: [], followUps: [] } };
  it("nothing runs or waits ends the run; a stream, a queued steer or a turn starting keeps it", () => {
    expect(stateIsIdle(idle)).toBe(true);
    expect(stateIsIdle({ ...idle, isStreaming: true })).toBe(false);
    expect(stateIsIdle({ ...idle, sessionActions: { queuedCount: 1, steering: ["x"], followUps: [] } })).toBe(false);
    expect(stateIsIdle({ ...idle, sessionActions: { queuedCount: 0, active: { kind: "turn" } } })).toBe(false);
  });
  it("after an abort the daemon suspends its queue, so queued input does not keep the run open; a turn already starting still does", () => {
    const suspended = { isStreaming: false, sessionActions: { queuedCount: 1, steering: [], followUps: ["later"] } };
    expect(stateIsIdle(suspended)).toBe(false);
    expect(stateIsIdle(suspended, true)).toBe(true);
    expect(
      stateIsIdle({ ...suspended, sessionActions: { ...suspended.sessionActions, active: { kind: "turn" } } }, true),
    ).toBe(false);
  });
  it("tells that the held run was ended by an abort", () => {
    const adapter = Object.assign(new DaemonEventAdapter(), { holdForeignStart: true });
    adapter.apply(frame(1, { type: "agent_start" }));
    adapter.startRun();
    adapter.apply(frame(2, { type: "agent_end", aborted: true }));
    expect(adapter.endedByAbort).toBe(true);
    adapter.apply(frame(3, { type: "session_action_update", actions: { queuedCount: 0 } }));
    expect(adapter.endedByAbort).toBe(false);
  });
});
