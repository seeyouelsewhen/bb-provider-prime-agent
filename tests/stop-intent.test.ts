import { describe, expect, it } from "vitest";
import { stopIntent } from "../src/bridge/stop-intent.js";

const thread = (extra: Record<string, unknown> = {}) => ({ thread: { archivedAt: null, deletedAt: null, ...extra } });

describe("stopIntent", () => {
  it("is the user's Stop only for an open thread while no server move runs", () => {
    expect(stopIntent(thread(), { move: null, lastMove: null })).toBe("live");
    expect(stopIntent(thread({ archivedAt: 1 }), { move: null })).toBe("gone");
    expect(stopIntent(thread({ deletedAt: 1 }), { move: null })).toBe("deleted");
    expect(stopIntent(thread(), { move: { status: { state: "switching" } } })).toBe("gone");
  });
  it("throws on an answer it does not understand, so the stop does not abort", () => {
    expect(() => stopIntent(thread(), { nothing: true })).toThrow();
  });
});
