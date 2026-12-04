import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PrimeEventTranslator } from "../src/delta-translation.js";

describe("turn.boundary checkpoint", () => {
  it("carries providerCheckpointId from run.completed", () => {
    const t = new PrimeEventTranslator();
    t.translate({ type: "run.started", runHandle: "r1" });
    expect(
      t.translate({ type: "run.completed", runHandle: "r1", status: "completed", providerCheckpointId: "75501e2b" }),
    ).toEqual([{ kind: "turn.boundary", providerTurnId: "r1", status: "completed", providerCheckpointId: "75501e2b" }]);
    t.translate({ type: "run.started", runHandle: "r2" });
    expect(t.translate({ type: "run.completed", runHandle: "r2", status: "completed" })).toEqual([
      { kind: "turn.boundary", providerTurnId: "r2", status: "completed" },
    ]);
  });
});

// The bridge's fork sequence itself is tested in bridge.conformance.test.ts ("thread/fork ...").
describe("daemon contract recordings (documentation, not a bridge test)", () => {
  it("fork-live.jsonl recording is intact: every daemon command of the recorded checkpoint fork succeeded", () => {
    const frames = readFileSync(new URL("./fixtures/fork-live.jsonl", import.meta.url), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { response: { success: boolean } });
    expect(frames.every((f) => f.response.success)).toBe(true);
  });
});
