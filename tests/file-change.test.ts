import { describe, expect, it } from "vitest";
import { DaemonEventAdapter } from "../src/bridge/daemon-events.js";
import type { SessionEvent } from "../src/bridge/daemon-client.js";
import { PrimeEventTranslator, fileChange } from "../src/delta-translation.js";

const frame = (event: Record<string, unknown> & { type: string }, sequence = 1): SessionEvent => ({
  activeSessionId: "s",
  event,
  meta: { sequence, cursor: { generation: "g", sequence } },
});
const rendered = [" 10 a", " 11 b", "-12 old", "+12 new", "+13 ", " 14 c", "    ...", " 40 z"].join("\n");

describe("edit() diffs from the kernel", () => {
  it("strips the line-number column and adds bb file headers", () => {
    expect(fileChange({ path: "/p/x.py", diff: rendered })).toEqual({
      type: "fileChange",
      changes: [
        { path: "/p/x.py", kind: "update", diff: "--- a/p/x.py\n+++ b/p/x.py\n a\n b\n-old\n+new\n+\n c\n ...\n z\n" },
      ],
    });
  });
  it("emits one fileChange row per diff nested under the cell, after the cell closes", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    adapter.expectRun("run:1");
    const frames = [
      frame({ type: "agent_start" }, 1),
      frame(
        { type: "tool_execution_start", toolCallId: "c1", toolName: "python_repl", args: { code: "await edit(...)" } },
        2,
      ),
      frame(
        {
          type: "tool_execution_end",
          toolCallId: "c1",
          toolName: "python_repl",
          isError: false,
          result: {
            content: [{ type: "text", text: "ok" }],
            details: {
              status: "ok",
              diffs: [
                { path: "/p/x.py", diff: rendered },
                { path: "/p/y.py", diff: "-1 a\n+1 b" },
              ],
            },
          },
        },
        3,
      ),
    ];
    const deltas = frames.flatMap((f) => adapter.apply(f).flatMap((e) => translator.translate(e)));
    expect(deltas.map((d) => [d.kind, "key" in d ? d.key : undefined])).toEqual([
      ["turn.open", undefined],
      ["item.open", { providerItemId: "c1" }],
      ["item.close", { providerItemId: "c1" }],
      ["item.open", { providerItemId: "c1/edit/0" }],
      ["item.close", { providerItemId: "c1/edit/0" }],
      ["item.open", { providerItemId: "c1/edit/1" }],
      ["item.close", { providerItemId: "c1/edit/1" }],
    ]);
    expect(deltas[6]).toMatchObject({
      item: {
        type: "fileChange",
        changes: [{ path: "/p/y.py", kind: "update", diff: "--- a/p/y.py\n+++ b/p/y.py\n-a\n+b\n" }],
      },
      status: "completed",
      providerTurnId: "run:1",
    });
  });
  it("replays diffs from a finished transcript", () => {
    const events = new DaemonEventAdapter().replay(
      [
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "python_repl", arguments: { code: "x" } }] },
        {
          role: "toolResult",
          toolCallId: "t1",
          content: [{ type: "text", text: "Edited" }],
          details: { diffs: [{ path: "/p/x.py", diff: "-1 a\n+1 b" }] },
        },
      ],
      "h",
    );
    expect(events.find((e) => e.type === "tool.close")).toMatchObject({
      diffs: [{ path: "/p/x.py", diff: "-1 a\n+1 b" }],
    });
  });
});
