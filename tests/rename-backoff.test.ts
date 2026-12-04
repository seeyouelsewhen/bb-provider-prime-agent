import { describe, expect, it } from "vitest";
import { RenameBackoff } from "../src/rename-backoff.js";

describe("RenameBackoff", () => {
  it("holds a failing title back with doubling pauses, lets a new title through, and forgets after a success", () => {
    const b = new RenameBackoff();
    expect(b.allowed("t", "A", 0)).toBe(true);
    b.failed("t", "A", 0);
    expect(b.allowed("t", "A", 29_999)).toBe(false);
    expect(b.allowed("t", "A", 30_000)).toBe(true);
    b.failed("t", "A", 30_000);
    expect(b.allowed("t", "A", 89_999)).toBe(false);
    expect(b.allowed("t", "B", 30_001)).toBe(true);
    b.succeeded("t");
    expect(b.allowed("t", "A", 30_001)).toBe(true);
  });
});
