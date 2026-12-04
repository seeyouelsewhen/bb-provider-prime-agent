import { describe, expect, it } from "vitest";
import { duration, money, relativeTime, shortId } from "../src/ui/format.js";

const now = Date.parse("2026-12-03T10:00:00Z");

describe("relativeTime", () => {
  it("says how long ago or how soon", () => {
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 3 * 60_000, now)).toBe("3m ago");
    expect(relativeTime("2026-12-03T07:00:00Z", now)).toBe("3h ago");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2d ago");
    expect(relativeTime(now + 5 * 60_000, now)).toBe("in 5m");
    expect(relativeTime(now + 10_000, now)).toBe("in a moment");
  });
  it("shows a dash for a missing or invalid time", () => {
    expect(relativeTime(null)).toBe("—");
    expect(relativeTime("not a date")).toBe("—");
  });
});

describe("number formats", () => {
  it("prices money and shortens ids", () => {
    expect(money(0.5472)).toBe("$0.55");
    expect(money(12.345)).toBe("$12.35");
    expect(money(8082.45)).toBe("$8,082");
    expect(shortId("01a23b6e-ece6-76c3-bea9-47f4ad13b338")).toBe("01a23b6e");
    expect(duration(12_000)).toBe("12s");
    expect(duration(245_000)).toBe("4m 05s");
    expect(duration(7_800_000)).toBe("2h 10m");
  });
});
