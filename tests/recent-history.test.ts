import { describe, expect, it } from "vitest";
import { HISTORY_TURNS, recentHistory } from "../src/bridge/recent-history.js";

const turns = (n: number) => Array.from({ length: n }, (_, i) => [{ role: "user" }, { role: "assistant", i }]).flat();

describe("recent history of an adopted session", () => {
  it("keeps all of a short session and skips nothing", () => {
    expect(recentHistory(turns(3), false)).toMatchObject({ skipped: 0 });
    expect(recentHistory(turns(3), false).messages).toHaveLength(6);
  });
  it("keeps the last turns of a long one and counts the messages left out", () => {
    const r = recentHistory(turns(HISTORY_TURNS + 5), false);
    expect(r.skipped).toBe(10);
    expect(r.messages[0]).toEqual({ role: "user" });
    expect(r.messages).toHaveLength(HISTORY_TURNS * 2);
  });
  it("leaves the turn in progress of a working session to the live stream", () => {
    const all = [...turns(2), { role: "user" }, { role: "assistant" }];
    expect(recentHistory(all, true).messages).toHaveLength(4);
    expect(recentHistory(all, false).messages).toHaveLength(6);
  });
});
