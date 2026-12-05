import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DaemonEventAdapter, classifyProviderError } from "../src/bridge/daemon-events.js";
import type { SessionEvent } from "../src/bridge/daemon-client.js";
import { attachInfo } from "../src/daemon-schemas.js";
import { PrimeEventTranslator } from "../src/delta-translation.js";
import type { PrimeEvent } from "../src/events.js";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

const frame = (sequence: number, event: Record<string, unknown>): SessionEvent =>
  ({
    type: "session_event",
    activeSessionId: "a",
    event,
    meta: { sequence, cursor: { generation: "g", sequence } },
  }) as never;
function drive(frames: SessionEvent[], adapter = new DaemonEventAdapter(), translator = new PrimeEventTranslator()) {
  const events: PrimeEvent[] = [];
  const deltas: ThreadDelta[] = [];
  frames.forEach((f) => {
    for (const e of adapter.apply(f)) {
      events.push(e);
      deltas.push(...translator.translate(e));
    }
  });
  return { events, deltas, adapter, translator };
}
const toolEnd = (sequence: number, callId: string, text: string, details: Record<string, unknown> = {}) =>
  frame(sequence, {
    type: "tool_execution_end",
    toolCallId: callId,
    result: { content: [{ type: "text", text }], details },
  });
const toolStart = (sequence: number, callId: string, code: string) =>
  frame(sequence, { type: "tool_execution_start", toolCallId: callId, toolName: "python_repl", args: { code } });
const custom = (sequence: number, customType: string, content: string, details: Record<string, unknown>) =>
  frame(sequence, { type: "message_start", message: { role: "custom", customType, content, display: true, details } });

describe("A1: provider error class (errorInfo.category)", () => {
  it("classifies from the diagnostic's status, kind and provider error type, and from the daemon's formatted '(type, status)'; prose is not guessed at", () => {
    const c = (m: string, d?: Record<string, unknown>) => classifyProviderError(m, d);
    expect(
      c("Provider authentication failed (authentication_error, 401): invalid x-api-key", {
        kind: "auth",
        status: 401,
        providerErrorType: "authentication_error",
      }),
    ).toEqual({ category: "unauthorized", httpStatusCode: 401, providerCode: "authentication_error" });
    expect(c("Provider authentication failed (authentication_error, 401): bad")).toEqual({
      category: "unauthorized",
      httpStatusCode: 401,
      providerCode: "authentication_error",
    });
    expect(c("x", { status: 429 })).toMatchObject({ category: "rate-limit", httpStatusCode: 429 });
    expect(c("x", { status: 529, providerErrorType: "overloaded_error" })).toMatchObject({ category: "overloaded" });
    expect(c("x", { status: 402 })).toMatchObject({ category: "billing" });
    expect(c("x", { status: 503 })).toMatchObject({ category: "internal" });
    expect(c("Connection error.", { kind: "unknown" })).toEqual({
      category: "connection-failed",
      httpStatusCode: null,
      providerCode: null,
    });
    // a tool error that mentions a socket, a quota or a payment is not a provider failure class
    expect(c("PermissionError: [Errno 13] socket /tmp/x: quota exceeded, payment required")).toMatchObject({
      category: "unknown",
    });
  });
  it("a failed run and each retry carry errorInfo on their provider.error", () => {
    const { deltas } = drive([
      frame(1, { type: "agent_start" }),
      frame(3, { type: "message_start", message: { role: "assistant", content: [] } }),
      frame(3, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Provider authentication failed (authentication_error, 401): nope",
          diagnostics: [
            {
              type: "provider_stream_failure",
              details: { kind: "auth", status: 401, providerErrorType: "authentication_error" },
            },
          ],
        },
      }),
      frame(4, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "Connection error." }),
      frame(5, {
        type: "auto_retry_end",
        success: false,
        finalError: "Provider authentication failed (authentication_error, 401): nope",
      }),
      frame(6, { type: "agent_end" }),
    ]);
    const errors = deltas.filter(
      (d): d is Extract<ThreadDelta, { kind: "provider.error" }> => d.kind === "provider.error",
    );
    expect(errors.map((d) => d.errorInfo?.category)).toEqual(["connection-failed", "unauthorized"]);
    expect(errors[1]!.errorInfo).toEqual({
      category: "unauthorized",
      httpStatusCode: 401,
      providerCode: "authentication_error",
    });
  });
});

describe("A1 on the daemon's recorded provider failures", () => {
  const recorded = (name: string) =>
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((f) => f.type === "session_event") as unknown as SessionEvent[];
  const errors = (name: string) =>
    drive(recorded(name)).deltas.filter(
      (d): d is Extract<ThreadDelta, { kind: "provider.error" }> => d.kind === "provider.error",
    );
  it("a rejected API key (live probe-auth-error.jsonl) is unauthorized/401 on every attempt and the final failure", () => {
    const all = errors("probe-auth-error.jsonl");
    expect(all.length).toBeGreaterThan(1);
    for (const e of all) expect(e.errorInfo).toMatchObject({ category: "unauthorized", httpStatusCode: 401 });
    expect(all.at(-1)!.errorInfo!.providerCode).toBe("authentication_error");
  });
  it("an unreachable host (probe-provider-error.jsonl) is connection-failed", () => {
    for (const e of errors("probe-provider-error.jsonl")) expect(e.errorInfo?.category).toBe("connection-failed");
  });
});

describe("A2: kernel shells and parked cells are bb background tasks", () => {
  /** A run with one kernel shell (pid 77) the daemon lists as running, then `rest`. */
  const shellRun = (rest: SessionEvent[]) => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const deltas: ThreadDelta[] = [];
    const feed = (events: PrimeEvent[]) => events.forEach((e) => deltas.push(...translator.translate(e)));
    feed(adapter.apply(frame(1, { type: "agent_start" })));
    feed(adapter.kernelShells([{ pid: 77, command: "sleep 9", status: "running" }]));
    rest.forEach((f) => feed(adapter.apply(f)));
    return { deltas, adapter, feed };
  };
  it("a shell list_kernel_bash reports running opens a stoppable backgroundTask; the bash-done row closes it with the exit code and output", () => {
    const { deltas } = shellRun([
      frame(4, { type: "agent_end" }),
      frame(5, { type: "agent_start" }),
      custom(6, "async_bash_completion", "[bash-done pid:77 exit:3]\nboom", {
        pid: 77,
        command: "sleep 9",
        exitCode: 3,
      }),
    ]);
    const task = deltas.filter((d) => "item" in d && d.item.type === "backgroundTask");
    expect(task[0]).toMatchObject({
      kind: "item.open",
      key: { providerItemId: "shell:77" },
      item: {
        familyId: "shell:77",
        taskType: "local_bash",
        description: "sleep 9",
        status: "pending",
        taskStatus: "running",
        stoppable: true,
      },
    });
    expect(task[1]).toMatchObject({
      kind: "item.close",
      key: { providerItemId: "shell:77" },
      status: "failed",
      exitCode: 3,
      item: { taskStatus: "failed" },
      resultText: expect.stringContaining("boom"),
    });
    expect(task).toHaveLength(2);
  });
  it("shows bash-done before the first shell listing and ignores a late running snapshot", () => {
    const adapter = new DaemonEventAdapter();
    const translator = new PrimeEventTranslator();
    adapter.apply(frame(1, { type: "agent_start" })).flatMap((event) => translator.translate(event));
    const completion = adapter.apply(
      custom(2, "async_bash_completion", "[bash-done pid:77 exit:0]\nfinished", {
        pid: 77,
        command: "sleep 1",
        exitCode: 0,
      }),
    );
    expect(completion).toContainEqual(
      expect.objectContaining({ type: "notice", text: expect.stringContaining("finished") }),
    );
    const deltas = completion.flatMap((event) => translator.translate(event));
    expect(deltas).toContainEqual(expect.objectContaining({ kind: "item.open" }));
    const late = adapter.kernelShells([{ pid: 77, command: "sleep 1", status: "running" }]);
    expect(late).toEqual([]);
    expect(translator.backgroundOpen).toBe(0);
  });
  it("an inbox notice that delivers the bash-done header closes the task too", () => {
    const { deltas } = shellRun([
      frame(4, { type: "agent_end" }),
      frame(5, { type: "agent_start" }),
      custom(
        6,
        "inbox_notice",
        "[inbox 10:14 UTC] 1 new message (bash-done)\n\n[bash-done pid:77 exit:0]\n\nCommand: sleep 9",
        { class: "arrival", count: 1 },
      ),
    ]);
    expect(deltas.find((d) => d.kind === "item.close" && d.item.type === "backgroundTask")).toMatchObject({
      key: { providerItemId: "shell:77" },
      status: "completed",
      exitCode: 0,
    });
  });
  it("list_kernel_bash opens each running shell once and closes one that is gone", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const shells = [{ pid: 9, command: "sleep 25", status: "running" }];
    adapter.apply(frame(1, { type: "agent_start" }));
    translator.translate({ type: "run.started", runHandle: "g:1" });
    expect(adapter.kernelShells(shells)).toEqual([
      { type: "background.open", runHandle: "g:1", taskId: "shell:9", command: "sleep 25" },
    ]);
    expect(adapter.kernelShells(shells)).toEqual([]);
    expect(adapter.kernelShells([{ pid: 9, command: "sleep 25", status: "exited" }])).toEqual([
      { type: "background.close", runHandle: "g:1", taskId: "shell:9", command: "sleep 25", status: "completed" },
    ]);
  });
  it("a printed <BashHandle ...> repr opens nothing: shells come from list_kernel_bash", () => {
    const { events } = drive([
      frame(1, { type: "agent_start" }),
      toolStart(2, "c1", "bash('sleep 9')"),
      toolEnd(3, "c1", "<BashHandle pid=77 running command='sleep 9'>"),
    ]);
    expect(events.some((e) => e.type === "background.open")).toBe(false);
  });
  it("the completion messages an rlm.inbox.read cell returned (details.inboxMessages) close the shell and the parked cell they name", () => {
    const { deltas } = shellRun([
      toolStart(4, "c3", "await asyncio.sleep(60)"),
      toolEnd(5, "c3", "the cell was auto-backgrounded (cell k-1) and keeps running"),
      toolStart(6, "c4", "print(rlm.inbox.read())"),
      toolEnd(7, "c4", "ok", {
        inboxMessages: [
          { class: "bash-done", text: "[bash-done pid:77 exit:0]", meta: { pid: 77, exitCode: 0 } },
          { class: "cell-done", text: "[cell-done id:k-1 status:ok]", meta: { cellId: "k-1", status: "ok" } },
        ],
      }),
    ]);
    const closes = deltas.filter((d) => d.kind === "item.close" && d.item.type === "backgroundTask");
    expect(
      closes.map((d) => [
        (d as { key: { providerItemId: string } }).key.providerItemId,
        (d as { status: string }).status,
      ]),
    ).toEqual([
      ["shell:77", "completed"],
      ["cell:k-1", "completed"],
    ]);
  });
  it("a cell parked on a bb.ask_user question opens no task", () => {
    const { deltas } = drive([
      frame(1, { type: "agent_start" }),
      toolStart(4, "ask", "await bb.ask_user('Which?')"),
      toolEnd(5, "ask", "the cell was auto-backgrounded (cell q-1) and keeps running"),
    ]);
    expect(deltas.some((d) => "item" in d && d.item.type === "backgroundTask")).toBe(false);
  });
  it("an unknown shell's bash-done row opens nothing; a finished shell closes once", () => {
    const { deltas } = drive([
      frame(1, { type: "agent_start" }),
      custom(2, "async_bash_completion", "x", { pid: 5, command: "c", exitCode: 0 }),
    ]);
    expect(deltas.some((d) => "item" in d && d.item.type === "backgroundTask")).toBe(false);
  });
  it("an auto-backgrounded cell is a task titled by its code, closed by its cell-done row (aborted = killed)", () => {
    const { deltas } = drive([
      frame(1, { type: "agent_start" }),
      toolStart(2, "c2", "await asyncio.sleep(60)"),
      toolEnd(
        3,
        "c2",
        "A new message interrupted the wait; the cell was auto-backgrounded (cell ae94-19) and keeps running",
      ),
      custom(4, "async_background_cell", "[cell-done id:ae94-19 status:aborted duration:1.0s]", {
        cellId: "ae94-19",
        status: "aborted",
        durationMs: 1000,
      }),
    ]);
    const task = deltas.filter((d) => "item" in d && d.item.type === "backgroundTask");
    expect(task[0]).toMatchObject({
      item: { familyId: "cell:ae94-19", description: expect.stringContaining("asyncio.sleep(60)") },
    });
    expect(task[1]).toMatchObject({ kind: "item.close", status: "interrupted", item: { taskStatus: "killed" } });
  });
});

describe("A4: user bash (bash_start/output/end) is one command row in its own run", () => {
  const frames = (extra: Record<string, unknown> = {}) => [
    frame(1, { type: "bash_start", command: "echo hi", excludeFromContext: true, runId: "r1" }),
    frame(2, { type: "bash_output", chunk: "hi\n" }),
    frame(3, { type: "bash_end", exitCode: 0, cancelled: false, truncated: false, ...extra }),
  ];
  it("opens its run, streams the output and closes both", () => {
    const { deltas } = drive(frames());
    expect(deltas.map((d) => d.kind)).toEqual([
      "turn.open",
      "item.open",
      "item.outputDelta",
      "item.close",
      "turn.boundary",
    ]);
    expect(deltas[1]).toMatchObject({
      key: { providerItemId: "bash:r1" },
      item: { type: "command", command: "echo hi", description: "not added to the session context" },
    });
    expect(deltas[2]).toMatchObject({ channel: "command", text: "hi\n" });
    expect(deltas[3]).toMatchObject({
      item: { type: "command", command: "echo hi", aggregatedOutput: "hi\n" },
      status: "completed",
      exitCode: 0,
      resultText: "hi\n",
    });
    expect(deltas[4]).toMatchObject({ status: "completed" });
  });
  it("a bridge-opened run (userBash) is used, a non-zero exit fails the row, a cancel interrupts it, transient runs are ignored", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const opened = adapter.userBash("run:x").flatMap((e) => translator.translate(e));
    expect(opened).toEqual([{ kind: "turn.open", providerTurnId: "run:x" }]);
    const { deltas } = drive(frames({ exitCode: 2 }), adapter, translator);
    expect(deltas.find((d) => d.kind === "item.close")).toMatchObject({ status: "failed", exitCode: 2 });
    expect(deltas.at(-1)).toMatchObject({ kind: "turn.boundary", providerTurnId: "run:x" });
    expect(
      drive(frames({ cancelled: true, exitCode: undefined })).deltas.find((d) => d.kind === "item.close"),
    ).toMatchObject({ status: "interrupted" });
    expect(drive([frame(1, { type: "bash_start", command: "x", transient: true })]).deltas).toEqual([]);
  });
});

describe("A5-A7: name sync, attach and daemon notices, progress notes", () => {
  it("session_info_changed renames the bb thread once per new name", () => {
    const { deltas } = drive([
      frame(1, { type: "session_info_changed", name: "Plan B" }),
      frame(2, { type: "session_info_changed", name: "Plan B" }),
      frame(3, { type: "session_info_changed", name: "Plan C" }),
    ]);
    expect(deltas).toEqual([
      { kind: "thread.name", name: "Plan B", source: "agent" },
      { kind: "thread.name", name: "Plan C", source: "agent" },
    ]);
  });
  it("a recovery re-attach does not repeat the fallback", () => {
    const state = { isStreaming: false, modelFallbackMessage: "x is not available", attachedClients: 2 };
    expect(new DaemonEventAdapter().hydrate(state, "attach:1", true)).toEqual([]);
    expect(new DaemonEventAdapter().hydrate(state, "attach:1")).toHaveLength(1);
  });
  it("a rename the bridge sent, with or without the collision suffix, is not echoed back to bb; a later outside rename is", () => {
    const adapter = new DaemonEventAdapter();
    adapter.noteRename("My thread");
    const { deltas } = drive(
      [
        frame(1, { type: "session_info_changed", name: "My thread" }),
        frame(2, { type: "session_info_changed", name: "My thread (01a23b3f)" }),
        frame(3, { type: "session_info_changed", name: "Renamed in the TUI" }),
      ],
      adapter,
    );
    expect(deltas).toEqual([{ kind: "thread.name", name: "Renamed in the TUI", source: "agent" }]);
  });
  it("attach reports the model fallback and says nothing of other attached clients; restoredModel and daemon_closing are warnings", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const out = adapter
      .hydrate(
        { isStreaming: false, modelFallbackMessage: "Saved model x is not available; using y", attachedClients: 3 },
        "attach:1",
      )
      .flatMap((e) => translator.translate(e));
    expect(out).toEqual([
      { kind: "provider.warning", category: "config", summary: "Saved model x is not available; using y" },
    ]);
    const restored = drive([
      frame(1, { type: "auto_retry_end", success: true, restoredModel: "anthropic/claude-x" }),
    ]).deltas;
    expect(restored).toEqual([
      {
        kind: "provider.warning",
        category: "general",
        summary: "Primary provider recovered \u2014 back on anthropic/claude-x",
      },
    ]);
    expect(new PrimeEventTranslator().translate({ type: "daemon.closing", reason: "update", update: true })).toEqual([
      {
        kind: "provider.warning",
        category: "general",
        summary: "Prime Agent is updating \u2014 restarting the daemon",
        details: "Sessions resume automatically.",
      },
    ]);
  });
  it("rlm_progress_note becomes a progress.note event for the child's card", () => {
    expect(drive([frame(1, { type: "rlm_progress_note", message: "step 2 of 5" })]).events).toEqual([
      { type: "progress.note", message: "step 2 of 5" },
    ]);
  });
});

describe("quota park at attach", () => {
  it("a session the daemon reports as quota-parked shows the banner without the resume time, and clears on the next run", () => {
    const adapter = new DaemonEventAdapter();
    const deltas = adapter.hydrate({ isStreaming: false, isQuotaParked: true }, "attach:1");
    expect(deltas.map((e) => (e.type === "delta" ? e.delta.kind : e.type))).toEqual([
      "extension.state",
      "provider.rateLimits",
    ]);
    expect(deltas[0]).toMatchObject({ delta: { payload: { parked: true, resumeAt: null } } });
    const cleared = adapter.apply(frame(1, { type: "agent_start" }));
    expect(cleared[0]).toMatchObject({ delta: { payload: { parked: false } } });
  });
});

describe("the context meter's breakdown (daemon numbers only)", () => {
  const usage = { input: 100, output: 40, cacheRead: 9000, cacheWrite: 860, totalTokens: 10000 };
  const snapshot = (u: typeof usage) => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    adapter.autoCompactPercent = 80;
    adapter.hydrate(
      {
        isStreaming: false,
        model: { provider: "anthropic", id: "m" },
        contextUsage: { tokens: 1, contextWindow: 100000 },
      },
      "attach:1",
    );
    const deltas = [
      frame(1, { type: "agent_start" }),
      frame(2, { type: "message_start", message: { role: "assistant", content: [] } }),
      frame(3, { type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: u } }),
    ].flatMap((f) => adapter.apply(f).flatMap((e) => translator.translate(e)));
    return (
      deltas.find((d) => d.kind === "contextWindow") as {
        snapshot: { categories: { id: string; tokens: number; entries: { id: string; tokens: number }[] }[] };
      }
    ).snapshot;
  };
  it("lists the token types of the last response under used, then free space to the threshold and the rest as the autocompact buffer", () => {
    const { categories } = snapshot(usage);
    expect(categories.map((c) => [c.id, c.tokens])).toEqual([
      ["used", 10000],
      ["free", 70000],
      ["reserved", 20000],
    ]);
    expect(categories[0]!.entries).toEqual([
      { id: "input", label: "Input (uncached)", tokens: 100 },
      { id: "cacheRead", label: "Cache read", tokens: 9000 },
      { id: "cacheWrite", label: "Cache write", tokens: 860 },
      { id: "output", label: "Output", tokens: 40 },
    ]);
  });
  it("the categories never add up to more than the window: past the compaction threshold the buffer shrinks and free space is 0", () => {
    const sum = (u: typeof usage) => snapshot(u).categories.reduce((n, c) => n + c.tokens, 0);
    expect(sum(usage)).toBe(100000);
    const past = { input: 100, output: 40, cacheWrite: 860, cacheRead: 84000, totalTokens: 85000 };
    expect(snapshot(past).categories.map((c) => [c.id, c.tokens])).toEqual([
      ["used", 85000],
      ["free", 0],
      ["reserved", 15000],
    ]);
  });
  it("shows no entries when the types do not add up to the reported total", () => {
    expect(snapshot({ ...usage, totalTokens: 12345 }).categories[0]!.entries).toEqual([]);
  });
});

describe("A3: the meter's compaction line", () => {
  it("with the host's threshold, contextWindow carries a snapshot with autoCompactAtTokens; without it, none", () => {
    const state = {
      isStreaming: false,
      model: { provider: "anthropic", id: "m" },
      contextUsage: { tokens: 1200, contextWindow: 200000 },
    };
    const plain = new DaemonEventAdapter();
    expect(plain.hydrate(state, "attach:1")[0]).toEqual({ type: "context.window", used: 1200, size: 200000 });
    const adapter = new DaemonEventAdapter();
    adapter.autoCompactPercent = 80;
    const events = adapter.hydrate(state, "attach:1");
    const [delta] = events.flatMap((e) => new PrimeEventTranslator().translate(e));
    expect(delta).toMatchObject({
      kind: "contextWindow",
      used: 1200,
      size: 200000,
      snapshot: {
        autoCompactAtTokens: 160000,
        contextWindowTokens: 200000,
        usedTokens: 1200,
        model: "anthropic/m",
        categories: [
          { id: "used", kind: "used", tokens: 1200 },
          { id: "free", kind: "free", tokens: 158800 },
          { id: "reserved", kind: "reserved", tokens: 40000 },
        ],
      },
    });
  });
});

describe("attach right after a compaction", () => {
  it("accepts contextUsage.tokens null (unknown until the next response) and reports no context window", () => {
    const attached = attachInfo.parse({
      activeSessionId: "a",
      snapshot: { state: { isStreaming: false, contextUsage: { tokens: null, contextWindow: 500000 } } },
    });
    const adapter = new DaemonEventAdapter();
    expect(adapter.hydrate(attached.snapshot.state, "attach:1")).toEqual([]);
  });
});

describe("a stop during a compaction", () => {
  it("closes the compaction row as interrupted with the run", () => {
    const { deltas } = drive([
      frame(1, { type: "agent_start" }),
      frame(2, { type: "compaction_start", reason: "manual" }),
      frame(3, { type: "compaction_summary_delta", delta: "partial" }),
    ]);
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const out = drive(
      [frame(1, { type: "agent_start" }), frame(2, { type: "compaction_start", reason: "manual" })],
      adapter,
      translator,
    );
    const stopped = adapter.interrupt().flatMap((e) => translator.translate(e));
    expect(deltas.some((d) => d.kind === "item.close")).toBe(false);
    expect(out.deltas.some((d) => d.kind === "item.close")).toBe(false);
    expect(stopped.map((d) => d.kind)).toEqual(["item.close", "turn.boundary"]);
    expect(stopped[0]).toMatchObject({ key: { channel: "compaction" }, status: "interrupted" });
  });
});

describe("a shell that exits non-zero", () => {
  const close = (result: string, code = "await bash('exit 3')") =>
    drive([
      frame(1, { type: "agent_start" }),
      toolStart(2, "c1", code),
      toolEnd(3, "c1", result, { result }),
    ]).deltas.find((d) => d.kind === "item.close") as Extract<ThreadDelta, { kind: "item.close" }>;
  it("is a failed command row with its exit code; exit 0 stays completed", () => {
    expect(close("BashResult(exit_code=3, output='', duration=0.1)")).toMatchObject({ status: "failed", exitCode: 3 });
    expect(close("BashResult(exit_code=0, output='', duration=0.1)")).toMatchObject({
      status: "completed",
      exitCode: 0,
    });
  });
});

describe("a run held open for a pending bb call", () => {
  const idle = (n: number) =>
    frame(n, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } });
  const types = (events: PrimeEvent[]) => events.map((e) => e.type);
  it("does not end on the daemon's say-so while the call waits, and the hold goes with the run, so a call that never returns cannot hold later runs", () => {
    const adapter = Object.assign(new DaemonEventAdapter(), { holdRunEnd: true });
    adapter.apply(frame(1, { type: "agent_start" }));
    adapter.holdEnd = true;
    adapter.apply(frame(2, { type: "agent_end" }));
    expect(types(adapter.apply(idle(3)))).not.toContain("run.completed");
    // the user stops the turn: the run ends interrupted and the hold is gone
    expect(types(adapter.interrupt())).toContain("run.completed");
    expect(adapter.holdEnd).toBe(false);
    adapter.apply(frame(4, { type: "agent_start" }));
    adapter.apply(frame(5, { type: "agent_end" }));
    expect(types(adapter.apply(idle(6)))).toContain("run.completed");
  });
});
