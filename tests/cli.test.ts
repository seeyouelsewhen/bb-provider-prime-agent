import { describe, expect, it } from "vitest";
import { primeCli, type PrimeThreadReads } from "../src/cli.js";
import type { Snapshot } from "../src/panel-contract.js";

const state = {
  heartbeats: {
    heartbeats: [
      {
        id: "hb1",
        status: "active",
        label: "pulse",
        prompt: "check the build",
        schedule: "every 5 minutes",
        nextRunAt: null,
        lastRunAt: null,
        runCount: 3,
      },
    ],
  },
} as unknown as Snapshot;
const usage = {
  rows: [
    {
      id: "a",
      depth: 0,
      label: "root",
      status: "active",
      model: "m",
      ownTokens: 10,
      ownCost: 0.2,
      totalTokens: 15,
      totalCost: 0.3,
      contextPercent: 2.4,
    },
    {
      id: "b",
      depth: 1,
      label: "child",
      status: "done",
      model: null,
      ownTokens: 5,
      ownCost: 0.1,
      totalTokens: 5,
      totalCost: 0.1,
      contextPercent: null,
    },
  ],
};
const reads: PrimeThreadReads = {
  sessionStats: async () => ({
    sessionFile: "/s.jsonl",
    sessionId: "s",
    userMessages: 1,
    assistantMessages: 2,
    toolCalls: 3,
    toolResults: 3,
    totalMessages: 6,
    cost: 0.5,
  }),
  snapshot: async (id) => {
    if (id === "none") throw new Error("No Prime session is attached to this thread yet.");
    return { ...state, usage };
  },
};
const run = (...argv: string[]) => primeCli(reads).run(argv, {});

describe("bb prime", () => {
  it("prints session stats, the cost tree and heartbeats", async () => {
    expect((await run("stats", "thr_1")).stdout).toContain("1 user, 2 assistant, 3 tool calls");
    const tree = (await run("context", "thr_1")).stdout!;
    expect(tree).toContain("root [active] m  own 10 tok $0.200  total 15 tok $0.300  context 2%");
    expect(tree).toContain("  child [done] -");
    expect((await run("heartbeats", "thr_1")).stdout).toContain("pulse  active  every 5 minutes  runs 3");
  });
  it("prints JSON with --json and fails for a thread without a Prime session", async () => {
    expect(JSON.parse((await run("stats", "thr_1", "--json")).stdout!)).toMatchObject({ cost: 0.5 });
    const missing = await run("heartbeats", "none");
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("No Prime session is attached");
  });
});
