import { describe, expect, it } from "vitest";
import { DaemonEventAdapter } from "../src/bridge/daemon-events.js";
import type { SessionEvent } from "../src/bridge/daemon-client.js";
import { PrimeEventTranslator } from "../src/delta-translation.js";
import { noticeView, type CustomMessage } from "../src/notice.js";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

const custom = (customType: string, content: unknown, details?: Record<string, unknown>): CustomMessage => ({
  customType,
  content,
  display: true,
  ...(details ? { details } : {}),
});

describe("noticeView: pa-tui custom_message rows", () => {
  it("hides display:false rows and the echo of a typed session command", () => {
    expect(noticeView({ ...custom("harness_digest", "x"), display: false })).toBeUndefined();
    expect(noticeView(custom("session_slash_command", "/goal status", { command: {} }))).toBeUndefined();
    expect(noticeView(custom("session_renamed", "[session_renamed]"))).toBeUndefined();
  });
  it("slash result: the text, tone from the severity", () => {
    expect(noticeView(custom("session_slash_command_result", "No active goal.", { severity: "info" }))).toMatchObject({
      title: "No active goal.",
      glyph: "Info",
    });
    expect(noticeView(custom("session_slash_command_result", "bad", { severity: "error" }))).toMatchObject({
      failed: true,
    });
  });
  it("agent message: counterpart name chain and the body", () => {
    const row = noticeView(
      custom("agent_message", "[agent-message from child:probe]\n\nready", {
        id: "agentmsg_1",
        message: "ready",
        from: { sessionId: "s1", activeSessionId: "aaa111", sessionName: "probe" },
      }),
    );
    expect(row).toMatchObject({ title: "From probe", headline: "ready", text: "ready", glyph: "Mail" });
    expect(
      noticeView(
        custom("agent_message", "x", { id: "a", message: "m", from: { activeSessionId: "aaa111", sessionId: "s" } }),
      )!.title,
    ).toBe("From aaa111");
    expect(noticeView(custom("agent_message", "raw", { id: 1 }))!.title).toBe("[agent_message]");
  });
  it("child exit notices: the child's name and the whole notice text, tied to the child id", () => {
    const text = "[child-exited: no-reply child:echo] done\nLast assistant text: hi";
    expect(noticeView(custom("rlm_child_terminal_notice", text, { childId: "sub-1" }))).toMatchObject({
      title: "From echo",
      headline: "ended without a reply",
      text: "done\nLast assistant text: hi",
    });
    expect(
      noticeView(custom("rlm_child_failure", "[child-failed child:echo] boom", { childId: "sub-2" })),
    ).toMatchObject({
      failed: true,
    });
  });
  it("inbox, shell, cell, factory, heartbeat, goal, kernel and skills rows carry the TUI's labels", () => {
    const title = (m: CustomMessage) => noticeView(m)!.title;
    expect(noticeView(custom("async_bash_completion", "t", { pid: 7, command: "c", exitCode: 2 }))).toMatchObject({
      title: "Background shell command failed \u00b7 exit 2",
      failed: true,
      exitCode: 2,
      task: { taskId: "shell:7", status: "failed" },
    });
    expect(title(custom("async_bash_completion", "t", { pid: 7, command: "c", exitCode: 0 }))).toBe(
      "Background shell command finished",
    );
    expect(title(custom("async_background_cell", "t", { status: "ok", durationMs: 339900 }))).toBe(
      "Background cell finished \u00b7 339.9s",
    );
    expect(noticeView(custom("async_background_cell", "t", { status: "error", durationMs: 1200 }))).toMatchObject({
      title: "Background cell failed \u00b7 1.2s",
      failed: true,
    });
    expect(title(custom("factory_progress_notice", "t", { kind: "budget_exceeded", runId: "run-1" }))).toBe(
      "Factory run budget exceeded \u00b7 run-1",
    );
    expect(title(custom("heartbeat_prompt", "p", { schedule: "every 10m" }))).toBe("Heartbeat prompt \u00b7 every 10m");
    expect(title(custom("heartbeat_prompt", "p", {}))).toBe("Heartbeat prompt \u00b7 scheduled");
    expect(title(custom("goal_context", "p", { kind: "continuation", objective: "ship  it\nnow" }))).toBe(
      "Goal continuation \u00b7 ship it now",
    );
    expect(noticeView(custom("ipython_state_restored", "p", { restored: false }))).toMatchObject({
      title: "Started fresh Python kernel",
      text: "",
    });
    expect(title(custom("python_skills_unavailable", "r", { skills: ["websearch", "edit"] }))).toBe(
      "Python skills unavailable \u00b7 websearch, edit",
    );
    expect(noticeView(custom("autonomous_status", "[autonomous-status: off]\n\nContinuations: 0/3."))).toMatchObject({
      title: "[autonomous_status]",
      text: "[autonomous-status: off]\n\nContinuations: 0/3.",
    });
  });
  it("refinement outcome: the outcome line and each edit with its fields", () => {
    const edits = [
      {
        action: "create",
        kind: "memory",
        id: "m1",
        applied: true,
        after: { title: "T", content: "a\nb", scope: "local" },
        reason: "why",
      },
      {
        action: "update",
        kind: "memory",
        id: "m2",
        applied: true,
        before: { title: "T", content: "old" },
        after: { title: "T", content: "new", scope: "local" },
      },
    ];
    const row = noticeView(
      custom("refinement_outcome", "x", { summary: "Two edits", scope: "local", refinementId: "refine_1", edits }),
    )!;
    expect(row).toMatchObject({
      title: "Memory updated",
      headline: "2 notes changed",
      glyph: "Sparkles",
      failed: false,
    });
    expect(row.text).toBe(
      [
        "Added: memory T",
        "  why",
        "Updated: memory T",
        "  Description:",
        "    - old",
        "    + new",
        "",
        "Two edits",
      ].join("\n"),
    );
    expect(row.text).not.toMatch(/refine_1|harness/i);
    const failed = noticeView(
      custom("refinement_outcome", "x", {
        summary: "s",
        scope: "global",
        refinementId: "r",
        edits: [{ action: "delete", kind: "skill", id: "k", applied: false, error: "nope" }],
      }),
    )!;
    expect(failed).toMatchObject({ title: "Skills update failed", headline: "0/1 edits applied", failed: true });
    expect(failed.text).toContain("Could not delete: global skill k (nope)");
  });
});

const frame = (sequence: number, event: Record<string, unknown>): SessionEvent =>
  ({
    type: "session_event",
    activeSessionId: "a",
    event,
    meta: { sequence, cursor: { generation: "g", sequence } },
  }) as never;
const run = (frames: SessionEvent[], adapter = new DaemonEventAdapter(), translator = new PrimeEventTranslator()) =>
  frames.flatMap((f) => adapter.apply(f).flatMap((e) => translator.translate(e)));
const customFrame = (sequence: number, message: CustomMessage) =>
  frame(sequence, { type: "message_start", message: { role: "custom", ...message } });

describe("custom rows through the adapter and translator", () => {
  it("a displayed custom row inside a run is one finished item with the TUI's header; the echo and hidden rows are dropped", () => {
    const deltas = run([
      frame(1, { type: "agent_start" }),
      customFrame(2, custom("session_slash_command", "/goal status", { command: {} })),
      customFrame(3, custom("session_slash_command_result", "No active goal.", { severity: "info" })),
      customFrame(4, { ...custom("harness_digest", "d"), display: false }),
    ]);
    expect(deltas.map((d) => d.kind)).toEqual(["turn.open", "item.open", "item.close"]);
    expect(deltas[2]).toMatchObject({
      kind: "item.close",
      key: { providerItemId: "notice:n3.0" },
      item: { type: "tool", tool: "session_slash_command_result", result: "No active goal." },
      presentation: { label: { completed: "No active goal." }, icon: { glyph: "Info" } },
      status: "completed",
      resultText: "No active goal.",
      providerTurnId: "g:1",
    });
  });
  it("outside a run a warning stays a thread warning, and any other row is a turn of its own that ends at once", () => {
    expect(run([customFrame(1, custom("model_prompt_error", "bad model"))])).toEqual([
      { kind: "provider.warning", summary: "bad model", details: "bad model" },
    ]);
    const deltas = run([
      customFrame(
        1,
        custom("refinement_outcome", "x", {
          summary: "s",
          edits: [{ action: "delete", kind: "memory", id: "m", applied: true, before: { title: "T" } }],
        }),
      ),
    ]);
    expect(deltas.map((d) => d.kind)).toEqual(["turn.open", "item.open", "item.close", "turn.boundary"]);
    expect(deltas[1]).toMatchObject({
      presentation: { label: { completed: "Memory updated" }, title: "\u00b7 1 note deleted" },
    });
  });
  it("a child's exit notice is a top-level row: bb counts rows nested under a card as subagents ('Ran 2 subagents' for one)", () => {
    const deltas = run([
      frame(1, { type: "agent_start" }),
      customFrame(
        2,
        custom("rlm_child_terminal_notice", "[child-exited: no-reply child:echo] done", { childId: "sub-1" }),
      ),
    ]);
    const close = deltas.at(-1) as { key: { providerItemId: string; parentRef?: string } };
    expect(close.key).toEqual({ providerItemId: "notice:n2.0" });
  });
  it("a finished child's transcript replays its custom rows in order", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const deltas = adapter
      .replay(
        [
          {
            role: "custom",
            customType: "agent_message",
            content: "raw",
            display: true,
            details: { id: "a1", message: "go", from: { sessionName: "parent" } },
          },
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "custom", customType: "harness_digest", content: "d", display: false },
        ],
        "h",
      )
      .flatMap((e) => translator.translate(e));
    expect(deltas.map((d) => d.kind)).toEqual([
      "turn.open",
      "item.open",
      "item.close",
      "item.open",
      "item.textClose",
      "turn.boundary",
    ]);
    expect(deltas.filter((d) => d.kind === "item.close")[0]).toMatchObject({
      key: { providerItemId: "notice:h0" },
      presentation: { label: { completed: "From parent" } },
      resultText: "go",
    });
  });
});

describe("inbox notices through the adapter", () => {
  const msg = (pid: number, exit: number) =>
    custom(
      "inbox_notice",
      `[inbox 10:00 UTC] 1 new message (bash-done); shown below and marked read; total waiting: 0.\n\n[bash-done pid:${pid} exit:${exit}]\n\nCommand: "sleep 9"\nslept`,
      {
        class: "arrival",
        count: 1,
      },
    );
  const open = (adapter: DaemonEventAdapter, translator: PrimeEventTranslator) => {
    adapter.apply(frame(1, { type: "agent_start" })).forEach((e) => translator.translate(e));
    translator.translate({ type: "run.started", runHandle: "g:1" });
    adapter.kernelShells([{ pid: 77, command: "sleep 9", status: "running" }]).forEach((e) => translator.translate(e));
  };
  it("a background command that finished well closes its own row and adds no inbox row", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    open(adapter, translator);
    const deltas = adapter.apply(customFrame(2, msg(77, 0))).flatMap((e) => translator.translate(e));
    expect(deltas.map((d) => d.kind)).toEqual(["item.close"]);
    expect(deltas[0]).toMatchObject({ item: { type: "backgroundTask" }, status: "completed" });
  });
  it("a shell the listing already closed leaves nothing for its successful notice to show", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    open(adapter, translator);
    adapter.kernelShells([]).forEach((e) => translator.translate(e));
    expect(adapter.apply(customFrame(2, msg(77, 0))).flatMap((e) => translator.translate(e))).toEqual([]);
    expect(
      adapter
        .apply(customFrame(3, msg(77, 4)))
        .flatMap((e) => translator.translate(e))
        .map((d) => d.kind),
    ).toEqual(["item.open", "item.close"]);
  });
  it("a shell listing that still shows the finished command running does not open it again", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    open(adapter, translator);
    adapter.apply(customFrame(2, msg(77, 0)));
    expect(adapter.kernelShells([{ pid: 77, command: "sleep 9", status: "running" }])).toEqual([]);
  });
  it("one that failed, or one whose row bb never had, still shows as an inbox row", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    open(adapter, translator);
    const failed = adapter.apply(customFrame(2, msg(77, 3))).flatMap((e) => translator.translate(e));
    expect(failed.map((d) => d.kind)).toEqual(["item.open", "item.close", "item.close"]);
    expect(failed[1]).toMatchObject({
      presentation: { label: { completed: "Background command failed" } },
      status: "failed",
    });
    const unknown = adapter.apply(customFrame(3, msg(88, 0))).flatMap((e) => translator.translate(e));
    expect(unknown[1]).toMatchObject({ presentation: { label: { completed: "Background command finished" } } });
  });
});

describe("compaction detail", () => {
  const compaction = (events: Record<string, unknown>[]): ThreadDelta[] =>
    run([frame(1, { type: "agent_start" }), ...events.map((e, i) => frame(i + 2, e))]).filter((d) =>
      ["item.open", "item.progress", "item.close", "context.compacted"].includes(d.kind),
    );
  it("names the reason and focus on the open item, streams the summary, closes with tokens and summary", () => {
    const deltas = compaction([
      { type: "compaction_start", reason: "threshold", customInstructions: "apples" },
      { type: "compaction_summary_delta", delta: "Part one." },
      { type: "compaction_summary_delta", delta: " Part two." },
      {
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        result: { summary: "Part one. Part two.", tokensBefore: 1234 },
      },
    ]);
    expect(deltas[0]).toMatchObject({
      kind: "item.open",
      key: { channel: "compaction" },
      presentation: { label: { pending: "Compacting context" }, title: "Auto-compacting \u00b7 focus: apples" },
    });
    expect(deltas.filter((d) => d.kind === "item.progress").map((d) => (d as { message: string }).message)).toEqual([
      "Part one.",
      "Part one. Part two.",
    ]);
    expect(deltas.find((d) => d.kind === "item.close")).toMatchObject({
      status: "completed",
      resultText: "Compacted from 1234 tokens\n\nPart one. Part two.",
    });
    expect(deltas.at(-1)).toMatchObject({ kind: "context.compacted" });
  });
  it("a manual compaction without instructions has no title; a skipped one reports the daemon's text", () => {
    const deltas = compaction([
      { type: "compaction_start", reason: "manual" },
      { type: "compaction_end", reason: "manual", aborted: false, errorMessage: "too short", errorSeverity: "warning" },
    ]);
    expect((deltas[0] as { presentation: { title?: string } }).presentation.title).toBeUndefined();
    expect(deltas[1]).toMatchObject({ status: "completed", resultText: "too short" });
  });
});
