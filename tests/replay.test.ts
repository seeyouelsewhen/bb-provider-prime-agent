import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DaemonEventAdapter } from "../src/bridge/daemon-events.js";
import type { SessionEvent } from "../src/bridge/daemon-client.js";
import type { PrimeEvent } from "../src/events.js";
import { attachedImageNames, PrimeEventTranslator, toolPresentation } from "../src/delta-translation.js";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

function sessionEvents(fixture: string): SessionEvent[] {
  return readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((frame) => frame.type === "session_event") as unknown as SessionEvent[];
}
// Turn and item deltas only: usage/contextWindow/provider.* deltas are additive and asserted elsewhere.
const CORE = new Set<ThreadDelta["kind"]>([
  "turn.open",
  "turn.boundary",
  "item.open",
  "item.textDelta",
  "item.textClose",
  "item.close",
]);
function replay(
  frames: SessionEvent[],
  adapter = new DaemonEventAdapter(),
  translator = new PrimeEventTranslator(),
  initial: ThreadDelta[] = [],
): ThreadDelta[] {
  return [
    ...initial,
    ...frames.flatMap((frame) => adapter.apply(frame).flatMap((e) => translator.translate(e))),
  ].filter((d) => CORE.has(d.kind));
}
const kinds = (deltas: ThreadDelta[]) => deltas.map((d) => d.kind);
const find = <K extends ThreadDelta["kind"]>(deltas: ThreadDelta[], kind: K) =>
  deltas.filter((d): d is Extract<ThreadDelta, { kind: K }> => d.kind === kind);

describe("recorded stream: attach mid-run (daemon-attach-midrun.jsonl)", () => {
  const frames = sessionEvents("daemon-attach-midrun.jsonl");
  const adapter = new DaemonEventAdapter(),
    translator = new PrimeEventTranslator();
  const deltas = replay(
    frames,
    adapter,
    translator,
    adapter.hydrate({ isStreaming: true }, "attach:4").flatMap((e) => translator.translate(e)),
  );

  it("opens the hydrated run first and closes it on agent_end", () => {
    expect(deltas[0]).toEqual({ kind: "turn.open", providerTurnId: "attach:4" });
    expect(deltas.at(-1)).toEqual({ kind: "turn.boundary", providerTurnId: "attach:4", status: "completed" });
    expect(find(deltas, "turn.boundary")).toHaveLength(1);
    expect(adapter.activeRun).toBeUndefined();
  });
  it("opens the tool item from tool_execution_start and closes it with the result text", () => {
    const opens = find(deltas, "item.open");
    expect(opens[0]).toMatchObject({
      key: { providerItemId: "toolu_01T9BoHUuHjGWU5aQYzDrs5L" },
      item: { type: "tool", tool: "python_repl", args: { code: "print(6*7)" } },
      presentation: {
        icon: { glyph: "Code" },
        label: { pending: "Running", completed: "Ran" },
        title: "print(6*7) · ↑ 1 lines",
      },
      providerTurnId: "attach:4",
    });
    const close = find(deltas, "item.close").find((d) => d.key.providerItemId === "toolu_01T9BoHUuHjGWU5aQYzDrs5L")!;
    expect(close.status).toBe("completed");
    // tool_execution_end carries no toolName; the name comes from the adapter's open-tool map.
    expect(close.item).toMatchObject({ type: "tool", tool: "python_repl" });
    expect((close.item as { result?: unknown }).result).toBe("42");
    expect(close.resultText).toBe("42");
  });
  it("streams the final assistant text as one agentMessage item", () => {
    const text = find(deltas, "item.open").filter((d) => d.item.type === "agentMessage");
    expect(text).toHaveLength(1);
    expect(text[0]!.key).toEqual({ providerItemId: "m19:text" });
    expect(find(deltas, "item.textDelta")).toEqual([
      {
        kind: "item.textDelta",
        key: { providerItemId: "m19:text" },
        channel: "agentMessage",
        text: "42",
        providerTurnId: "attach:4",
      },
    ]);
    expect(find(deltas, "item.textClose")).toEqual([
      {
        kind: "item.textClose",
        key: { providerItemId: "m19:text" },
        channel: "agentMessage",
        text: "42",
        providerTurnId: "attach:4",
      },
    ]);
  });
  it("ignores toolResult/user rows, turn_start/turn_end and toolcall deltas; text items settle on item.textClose alone", () => {
    expect(kinds(deltas)).toEqual([
      "turn.open",
      "item.open",
      "item.close",
      "item.open",
      "item.textDelta",
      "item.textClose",
      "turn.boundary",
    ]);
  });
});

describe("recorded stream: three prompted runs (daemon-runs.jsonl)", () => {
  const frames = sessionEvents("daemon-runs.jsonl");
  const adapter = new DaemonEventAdapter(),
    translator = new PrimeEventTranslator();
  adapter.expectRun("run:req-1");
  const deltas = replay(frames, adapter, translator);
  const turns = find(deltas, "turn.open").flatMap((d) => (d.providerTurnId ? [d.providerTurnId] : []));

  it("maps the expected run handle to the first agent_start and derives handles for unexpected runs", () => {
    expect(turns).toHaveLength(3);
    expect(turns[0]).toBe("run:req-1");
    expect(turns[1]).toMatch(/^[0-9a-f]+:37$/);
    expect(turns[2]).toMatch(/^[0-9a-f]+:49$/);
    expect(
      find(deltas, "turn.boundary")
        .filter((d) => d.providerTurnId)
        .map((d) => [d.providerTurnId, d.status]),
    ).toEqual(turns.map((t) => [t, "completed"]));
  });
  it("keeps items inside their run and in stream order", () => {
    const first = deltas.slice(0, deltas.findIndex((d) => d.kind === "turn.boundary") + 1);
    expect(
      first.every((d) => d.kind === "turn.open" || d.kind === "turn.boundary" || d.providerTurnId === "run:req-1"),
    ).toBe(true);
    expect(kinds(first)).toEqual([
      "turn.open",
      "item.open",
      "item.textDelta",
      "item.textDelta",
      "item.textClose",
      "item.open",
      "item.close",
      "item.open",
      "item.textDelta",
      "item.textClose",
      "turn.boundary",
    ]);
    expect(find(first, "item.open").map((d) => d.item.type)).toEqual(["agentMessage", "tool", "agentMessage"]);
    // Assistant text that precedes a tool call closes with the message's full text from message_end.
    expect(find(first, "item.textClose")[0]!.text).toBe(
      "6×7 is 42 because it's six groups of seven: 7+7+7+7+7+7 = 42.",
    );
  });
  it("a text-only run has exactly one item", () => {
    const second = deltas.filter((d) => "providerTurnId" in d && d.providerTurnId === turns[1]);
    expect(kinds(second)).toEqual([
      "turn.open",
      "item.open",
      "item.textDelta",
      "item.textDelta",
      "item.textClose",
      "turn.boundary",
    ]);
    expect(find(second, "item.textClose")[0]!.text).toBe("1009");
  });
});

// The recorded providers emitted no thinking blocks; these frames follow the worker/turn.rs shapes with a thinking_delta.
function frame(sequence: number, event: Record<string, unknown>): SessionEvent {
  return {
    activeSessionId: "s1",
    event: event as SessionEvent["event"],
    meta: { sequence, cursor: { generation: "gen", sequence } },
  };
}
describe("tool presentation", () => {
  it("names bb tools; kernel cells are presented by cellView", () => {
    expect(toolPresentation("python_repl")).toBeUndefined();
    expect(toolPresentation("ask", "bb")).toEqual({
      icon: { glyph: "Toolbox" },
      label: { pending: "bb: ask", completed: "bb: ask" },
    });
  });
});

describe("synthetic frames", () => {
  it("translates thinking deltas to a reasoning item", () => {
    const deltas = replay([
      frame(1, { type: "agent_start" }),
      frame(2, { type: "message_start", message: { role: "assistant", content: [] } }),
      frame(3, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "six times " } }),
      frame(4, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "seven" } }),
      frame(5, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "42" } }),
      frame(6, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "six times seven" },
            { type: "text", text: "42" },
          ],
          stopReason: "stop",
        },
      }),
      frame(7, { type: "agent_end", messages: [] }),
    ]);
    expect(kinds(deltas)).toEqual([
      "turn.open",
      "item.open",
      "item.textDelta",
      "item.textDelta",
      "item.open",
      "item.textDelta",
      "item.textClose",
      "item.textClose",
      "turn.boundary",
    ]);
    expect(find(deltas, "item.open")[0]).toMatchObject({
      key: { providerItemId: "m2:thinking" },
      item: { type: "reasoning" },
    });
    expect(
      find(deltas, "item.textDelta")
        .slice(0, 2)
        .map((d) => [d.channel, d.text]),
    ).toEqual([
      ["reasoningText", "six times "],
      ["reasoningText", "seven"],
    ]);
    expect(find(deltas, "item.textClose").map((d) => [d.key.providerItemId, d.text])).toEqual([
      ["m2:thinking", "six times seven"],
      ["m2:text", "42"],
    ]);
  });
  it("reports an aborted agent_end as an interrupted turn and settles open items", () => {
    const deltas = replay([
      frame(1, { type: "agent_start" }),
      frame(2, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "sleep" },
      }),
      frame(3, { type: "agent_end", messages: [], aborted: true }),
    ]);
    expect(kinds(deltas)).toEqual(["turn.open", "item.open", "item.close", "turn.boundary"]);
    expect(find(deltas, "item.close")[0]!.status).toBe("interrupted");
    expect(find(deltas, "turn.boundary")[0]!.status).toBe("interrupted");
  });
  it("closes assistant text with message_end's content, not the concatenated deltas", () => {
    const deltas = replay([
      frame(1, { type: "agent_start" }),
      frame(2, { type: "message_start", message: { role: "assistant", content: [] } }),
      frame(3, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "4" } }),
      frame(4, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "2" } }),
      frame(5, {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "42 (final)" }], stopReason: "stop" },
      }),
    ]);
    expect(find(deltas, "item.textDelta").map((d) => d.text)).toEqual(["4", "2"]);
    expect(find(deltas, "item.textClose")).toEqual([
      {
        kind: "item.textClose",
        key: { providerItemId: "m2:text" },
        channel: "agentMessage",
        text: "42 (final)",
        providerTurnId: "gen:1",
      },
    ]);
  });
  it("a tool_execution_end without its start still opens and closes the item; a failed result carries the error", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const deltas = [
      frame(1, { type: "agent_start" }),
      frame(2, {
        type: "tool_execution_end",
        toolCallId: "late-1",
        toolName: "python_repl",
        isError: true,
        result: { content: [{ type: "text", text: "Traceback" }], details: { status: "error" } },
      }),
      frame(3, { type: "tool_execution_update", toolCallId: "unknown", partialResult: "x" }),
    ].flatMap((f) => adapter.apply(f).flatMap((e) => translator.translate(e)));
    expect(kinds(deltas)).toEqual(["turn.open", "item.open", "item.close"]);
    expect(deltas[1]).toMatchObject({ key: { providerItemId: "late-1" }, item: { type: "tool", tool: "python_repl" } });
    expect(deltas[2]).toMatchObject({
      kind: "item.close",
      key: { providerItemId: "late-1" },
      item: { type: "tool", tool: "python_repl", result: "Traceback", error: "Traceback" },
      presentation: { title: "↓ 1 lines", detail: "Traceback" },
      status: "failed",
      resultText: "Traceback",
      providerTurnId: "gen:1",
    });
  });
  it("usage: each assistant message adds to the running total; an aborted message reports none", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const usage = (input: number, output: number) => ({
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
    });
    const message = (sequence: number, stopReason: string, u: ReturnType<typeof usage>) => [
      frame(sequence, { type: "message_start", message: { role: "assistant", content: [] } }),
      frame(sequence + 1, {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "x" }], stopReason, usage: u },
      }),
    ];
    const deltas = [
      ...adapter.hydrate({ isStreaming: false, contextUsage: { tokens: 0, contextWindow: 1000 } }, "attach:0"),
      ...[
        frame(1, { type: "agent_start" }),
        ...message(2, "stop", usage(10, 5)),
        ...message(4, "toolUse", usage(20, 1)),
        ...message(6, "aborted", usage(99, 99)),
      ].flatMap((f) => adapter.apply(f)),
    ].flatMap((e) => translator.translate(e));
    expect(
      find(deltas, "usage").map((d) => [
        d.last.inputTokens,
        d.last.outputTokens,
        d.total.totalTokens,
        d.modelContextWindow,
      ]),
    ).toEqual([
      [10, 5, 15, 1000],
      [20, 1, 36, 1000],
    ]);
    expect(find(deltas, "contextWindow").map((d) => d.used)).toEqual([0, 15, 21]);
  });
  it("a message_end with stopReason error fails the turn with its errorMessage even when agent_end carries none", () => {
    const deltas = replay([
      frame(1, { type: "agent_start" }),
      frame(2, { type: "message_start", message: { role: "assistant", content: [] } }),
      frame(3, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "overloaded",
          usage: { input: 1 },
        },
      }),
      frame(4, { type: "agent_end", messages: [] }),
    ]);
    expect(find(deltas, "turn.boundary")).toEqual([
      { kind: "turn.boundary", providerTurnId: "gen:1", status: "failed", error: { message: "overloaded" } },
    ]);
  });
  it("the attach snapshot's model is the fallback's original model when the first retry switches providers", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const deltas = [
      ...adapter.hydrate({ isStreaming: false, model: { provider: "deadhaiku", id: "claude-haiku-4-5" } }, "attach:0"),
      ...[
        frame(1, { type: "agent_start" }),
        frame(2, {
          type: "auto_retry_start",
          attempt: 1,
          maxAttempts: 3,
          errorMessage: "Connection error.",
          backupModel: "anthropic/claude-haiku-4-5",
        }),
      ].flatMap((f) => adapter.apply(f)),
    ].flatMap((e) => translator.translate(e));
    expect(find(deltas, "provider.modelFallback")).toEqual([
      {
        kind: "provider.modelFallback",
        originalModel: "deadhaiku/claude-haiku-4-5",
        fallbackModel: "anthropic/claude-haiku-4-5",
        reason: "provider",
        message: "Connection error.",
      },
    ]);
  });
  it("a repeated running rlm_child_update updates the open card instead of opening a second one", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const child = (status: string, durationMs: number) => ({
      type: "rlm_child_update",
      child: { id: "sub-1", activeSessionId: "kid", status, label: "count", durationMs },
    });
    const deltas = [
      frame(1, { type: "agent_start" }),
      frame(2, child("running", 0)),
      frame(3, child("running", 2000)),
    ].flatMap((f) => adapter.apply(f).flatMap((e) => translator.translate(e)));
    expect(kinds(deltas)).toEqual(["turn.open", "item.open", "item.progress"]);
    expect(deltas[2]).toEqual({
      kind: "item.progress",
      key: { providerItemId: "sub-1" },
      snapshot: { type: "delegation", childRef: "kid", label: "count", background: true, summary: "running 2s" },
    });
  });
  it("drops session events that arrive before any run", () => {
    expect(
      replay([
        frame(1, { type: "message_start", message: { role: "assistant", content: [] } }),
        frame(2, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } }),
      ]),
    ).toEqual([]);
  });
  it("interrupt() closes the active run", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    adapter.expectRun("gen:1");
    const deltas = replay([frame(1, { type: "agent_start" })], adapter, translator);
    expect(deltas).toEqual([{ kind: "turn.open", providerTurnId: "gen:1" }]);
    expect(adapter.interrupt().flatMap((e) => translator.translate(e))).toEqual([
      { kind: "turn.boundary", providerTurnId: "gen:1", status: "interrupted" },
    ]);
    expect(adapter.interrupt()).toEqual([]);
  });
});

// Provoked paths against a scratch daemon (scripts/probe-live.ts): the fixture lines are {label, command, response} records in response order and raw session_event frames.
// The driver mirrors the bridge's calls around the recorded commands: expectRun + run.started on prompt, compact() before the manual compaction_start, settle() on the compact response.
interface ProbeCommand {
  label: string;
  command: { type: string };
  response: { success: boolean; error?: string; data?: unknown };
}
function probe(fixture: string, imageDir?: string): { deltas: ThreadDelta[]; adapter: DaemonEventAdapter } {
  const lines = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const adapter = new DaemonEventAdapter(),
    translator = new PrimeEventTranslator(undefined, imageDir);
  const deltas: ThreadDelta[] = [];
  const emit = (events: PrimeEvent[]) => deltas.push(...events.flatMap((e) => translator.translate(e)));
  for (const line of lines) {
    if (line.type === "session_event") {
      const frame = line as unknown as SessionEvent;
      if (frame.event.type === "compaction_start" && frame.event.reason === "manual")
        emit(adapter.compact(`compact:${frame.meta.sequence}`));
      emit(adapter.apply(frame));
      continue;
    }
    const { label, command, response } = line as unknown as ProbeCommand;
    if (command.type === "prompt") {
      adapter.expectRun(`run:${label}`);
      emit([{ type: "run.started", runHandle: `run:${label}` }]);
    }
    if (command.type === "compact") emit(adapter.settle(response.success ? undefined : response.error));
  }
  return { deltas, adapter };
}

describe("provoked: unreachable provider, retries exhausted (probe-provider-error.jsonl)", () => {
  const { deltas, adapter } = probe("probe-provider-error.jsonl");
  it("keeps one turn across the daemon's retry runs and fails it with the final error", () => {
    expect(find(deltas, "turn.open")).toEqual([{ kind: "turn.open", providerTurnId: "run:3:prompt" }]);
    expect(find(deltas, "turn.boundary")).toEqual([
      {
        kind: "turn.boundary",
        providerTurnId: "run:3:prompt",
        status: "failed",
        error: { message: "Connection error." },
      },
    ]);
    expect(adapter.activeRun).toBeUndefined();
  });
  it("reports each auto_retry_start as a retrying provider.error and the exhaustion as a final one", () => {
    const errors = find(deltas, "provider.error");
    expect(errors.map((d) => [d.message, d.willRetry ?? false])).toEqual([
      ["Provider error, retrying (1/3)", true],
      ["Provider error, retrying (2/3)", true],
      ["Provider error, retrying (3/3)", true],
      ["Provider error", false],
    ]);
    expect(errors.every((d) => d.detail === "Connection error." && d.providerTurnId === "run:3:prompt")).toBe(true);
    expect(find(deltas, "provider.modelFallback")).toEqual([]);
  });
  it("opens no items: the failed assistant messages have no content and the provider_retry_outcome custom row is dropped", () => {
    expect(find(deltas, "item.open")).toEqual([]);
  });
});

describe("provoked: unreachable provider with a backup provider for the same model (probe-provider-fallback.jsonl)", () => {
  const { deltas } = probe("probe-provider-fallback.jsonl");
  it("announces the backup model once and completes the turn with the backup's answer", () => {
    expect(find(deltas, "provider.modelFallback")).toEqual([
      {
        kind: "provider.modelFallback",
        originalModel: "deadhaiku/claude-haiku-4-5",
        fallbackModel: "anthropic/claude-haiku-4-5",
        reason: "provider",
        message: "Connection error.",
      },
    ]);
    // The daemon counts the backup switch as attempt 4 of maxAttempts 3.
    expect(find(deltas, "provider.error").map((d) => [d.message, d.willRetry])).toEqual(
      [1, 2, 3, 4].map((n) => [`Provider error, retrying (${n}/3)`, true]),
    );
    expect(find(deltas, "turn.boundary")).toEqual([
      { kind: "turn.boundary", providerTurnId: "run:3:prompt", status: "completed" },
    ]);
    expect(find(deltas, "item.textClose").map((d) => d.text)).toEqual(["OK"]);
  });
  it("ignores the auto_retry_end that follows agent_end", () => {
    expect(kinds(deltas).filter((k) => k === "turn.boundary" || k === "turn.open")).toEqual([
      "turn.open",
      "turn.boundary",
    ]);
  });
});

describe("provoked: rejected credentials (probe-auth-error.jsonl)", () => {
  const { deltas } = probe("probe-auth-error.jsonl");
  it("retries once, then fails the turn with the provider's 401 text", () => {
    const errors = find(deltas, "provider.error");
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({ message: "Provider error, retrying (1/3)", willRetry: true });
    expect(errors[1]!.detail).toMatch(/^Provider authentication failed \(authentication_error, 401\)/);
    expect(find(deltas, "turn.boundary")).toEqual([
      {
        kind: "turn.boundary",
        providerTurnId: "run:3:prompt",
        status: "failed",
        error: { message: errors[1]!.detail },
      },
    ]);
  });
});

describe("provoked: manual compaction, skipped then successful (probe-compaction.jsonl)", () => {
  const { deltas, adapter } = probe("probe-compaction.jsonl");
  const compactions = find(deltas, "item.open").filter((d) => d.item.type === "compaction");
  it("renders each compact command as its own turn with a compaction item", () => {
    expect(compactions.map((d) => d.providerTurnId)).toEqual(["compact:237", "compact:457"]);
    expect(find(deltas, "turn.open").map((d) => d.providerTurnId)).toEqual([
      "run:3:prompt",
      "compact:237",
      "run:7:prompt",
      "compact:457",
    ]);
    expect(find(deltas, "turn.boundary").map((d) => [d.providerTurnId, d.status])).toEqual([
      ["run:3:prompt", "completed"],
      ["compact:237", "completed"],
      ["run:7:prompt", "completed"],
      ["compact:457", "completed"],
    ]);
    expect(adapter.activeRun).toBeUndefined();
  });
  it("a too-short session closes the item completed with the daemon's message and warns compaction-skipped; the command's rejection adds nothing", () => {
    const skipped = find(deltas, "item.close").find((d) => d.providerTurnId === "compact:237")!;
    expect(skipped).toMatchObject({
      key: { channel: "compaction" },
      item: { type: "compaction" },
      status: "completed",
      resultText: "Session is too short to compact — try again once it grows",
    });
    expect(find(deltas, "provider.warning")).toEqual([
      {
        kind: "provider.warning",
        category: "compaction-skipped",
        summary: "Context compaction skipped",
        details: "Session is too short to compact — try again once it grows",
        vouchedTurn: true,
      },
    ]);
    expect(find(deltas, "provider.error")).toEqual([]);
  });
  it("a successful compaction closes the item and emits context.compacted on the compact turn", () => {
    expect(find(deltas, "item.close").find((d) => d.providerTurnId === "compact:457")).toEqual({
      kind: "item.close",
      key: { channel: "compaction" },
      item: { type: "compaction" },
      presentation: {
        label: { pending: "Compacting context", completed: "Compacted context" },
        icon: { glyph: "Layers" },
        title: "\u00b7 14k tokens",
      },
      status: "completed",
      resultText: expect.stringMatching(/^Compacted from 14168 tokens\n\nNo prior history\./),
      providerTurnId: "compact:457",
    });
    expect(find(deltas, "context.compacted")).toEqual([{ kind: "context.compacted", providerTurnId: "compact:457" }]);
  });
  it("the post-compaction refine child is a delegation card on the compact turn, closed as interrupted when the session was stopped", () => {
    const card = find(deltas, "item.open").find((d) => d.item.type === "delegation")!;
    expect(card).toMatchObject({
      key: { providerItemId: "sub-4f6fbc3f" },
      item: { type: "delegation", childRef: "42f683c9a701", background: true },
      providerTurnId: "compact:457",
    });
    expect(find(deltas, "item.close").find((d) => d.key.providerItemId === "sub-4f6fbc3f")).toMatchObject({
      status: "interrupted",
      item: { type: "delegation", summary: "cancelled \u00b7 0s" },
    });
  });
});

describe("provoked: cancel_rlm_child on a running subagent (probe-child-cancel.jsonl)", () => {
  const { deltas } = probe("probe-child-cancel.jsonl");
  const cards = deltas.filter(
    (d) => (d.kind === "item.open" || d.kind === "item.close") && d.key.providerItemId === "sub-481737c5",
  );
  it("opens the card inside the spawning turn and closes it interrupted after the turn ended", () => {
    expect(cards.map((d) => d.kind)).toEqual(["item.open", "item.close"]);
    expect(cards[0]).toMatchObject({
      item: {
        type: "delegation",
        childRef: "0e65895f8215",
        label: expect.stringMatching(/^sleeper: Count from 1 to 600/),
        summary: "running 0s · anthropic/claude-haiku-4-5",
      },
      providerTurnId: "run:3:prompt",
    });
    expect(cards[1]).toMatchObject({ status: "interrupted", item: { summary: "cancelled \u00b7 1s" } });
    expect(deltas.indexOf(cards[1]!)).toBeGreaterThan(deltas.indexOf(find(deltas, "turn.boundary")[0]!));
    expect("providerTurnId" in cards[1]!).toBe(false);
  });
});

describe("provoked: tool_execution_update from the kernel bootstrap (probe-tool-progress.jsonl)", () => {
  const { deltas } = probe("probe-tool-progress.jsonl");
  it("streams each startup message as item.progress on the open cell", () => {
    const progress = find(deltas, "item.progress");
    expect(progress.map((d) => (d as { message?: string }).message)).toEqual([
      "Starting Python kernel...",
      "Starting Python kernel...",
      "Restoring Python state...",
      "Restoring Python state...",
      "Preparing Python runtime...",
      "Preparing Python runtime...",
    ]);
    expect(
      progress.every(
        (d) => d.key.providerItemId === "toolu_01U8vnGYk7mhw66CTwvroxGa" && d.providerTurnId === "run:3:prompt",
      ),
    ).toBe(true);
    const open = find(deltas, "item.open").findIndex((d) => d.key.providerItemId === "toolu_01U8vnGYk7mhw66CTwvroxGa");
    expect(open).toBeGreaterThanOrEqual(0);
    expect(
      find(deltas, "item.close").find((d) => d.key.providerItemId === "toolu_01U8vnGYk7mhw66CTwvroxGa"),
    ).toMatchObject({ status: "completed", resultText: "42" });
  });
});

describe("provoked: attach_image in a cell (probe-image-result.jsonl)", () => {
  // Recorded against the live 0.10.7 daemon: tool_execution_end.result.content keeps the image block (type, data, mimeType) the kernel loaded; so does the attach snapshot's toolResult row.
  const imageDir = mkdtempSync(join(tmpdir(), "prime-replay-images-"));
  const cell = "toolu_01GdCSEmA9fLaUQCJxj8ZhsB";
  const { deltas } = probe("probe-image-result.jsonl", imageDir);
  afterAll(() => rmSync(imageDir, { recursive: true, force: true }));
  it("writes the image under the image dir, named after the file the cell attached, and shows an imageView row (top-level: a row nested under a cell makes bb count a subagent)", () => {
    const rows = deltas.filter((d) => d.key?.providerItemId === `${cell}/image/0`);
    expect(rows.map((d) => d.kind)).toEqual(["item.open", "item.close"]);
    const path = join(imageDir, `${cell}-0`, "probe.png");
    expect(rows[0]).toMatchObject({
      key: { providerItemId: `${cell}/image/0` },
      item: { type: "imageView", path },
      providerTurnId: "run:3:prompt",
    });
    expect(readFileSync(path).subarray(0, 8)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
    expect(find(deltas, "item.close").find((d) => d.key.providerItemId === cell)).toMatchObject({
      status: "completed",
      resultText: expect.stringMatching(/^'Loaded 1 image\(s\) into context: /),
    });
    expect(deltas.indexOf(rows[1]!)).toBeLessThan(deltas.indexOf(find(deltas, "turn.boundary")[0]!));
  });
  it("names the image after the file the cell attached, else a plain image, never the tool call's id", () => {
    expect(attachedImageNames("await attach_image('/tmp/a b/shot.png')\nattach_image(\"/x/y.jpg\")")).toEqual([
      "shot.png",
      "y.jpg",
    ]);
    expect(attachedImageNames("await attach_image(path)")).toEqual([]);
    expect(attachedImageNames("print(1)")).toEqual([]);
  });
  it("drops the image when the translator has no image dir", () => {
    expect(probe("probe-image-result.jsonl").deltas.some((d) => d.key?.providerItemId === `${cell}/image/0`)).toBe(
      false,
    );
  });
});
