import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sweepClaims, type Presence } from "../src/bridge/claim-sweep.js";
import { ClaimStore } from "../src/bridge/session-state.js";

const claim = (id: string) => ({
  bbThreadId: id,
  providerThreadId: `s-${id}`,
  sessionFile: `/sessions/${id}.jsonl`,
  adopted: true,
});

const DAY = 100 * 24 * 3600_000;

describe("the sweep of link records", () => {
  it("removes the records of deleted bb threads only, skips threads in use, and runs once a day", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const claims = new ClaimStore(join(dir, "claims"));
    for (const id of ["gone", "here", "asked-fail", "busy"]) await claims.save(claim(id));
    const state: Record<string, Presence> = {
      gone: "deleted",
      here: "present",
      "asked-fail": "unknown",
      busy: "deleted",
    };
    const asked: string[] = [];
    const presence = async (id: string) => (asked.push(id), state[id]!);
    expect(await sweepClaims(dir, claims, presence, (id) => id === "busy", DAY)).toBe(1);
    expect(asked.sort()).toEqual(["asked-fail", "gone", "here"]);
    expect((await claims.all()).map((c) => c.bbThreadId).sort()).toEqual(["asked-fail", "busy", "here"]);
    expect(await claims.session("s-gone")).toBeUndefined();
    expect(await sweepClaims(dir, claims, presence, () => false, DAY + 1000)).toBe(0);
    expect(await sweepClaims(dir, claims, presence, () => false, DAY + 25 * 3600_000)).toBe(1);
  });
});
