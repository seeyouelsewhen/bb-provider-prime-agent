import { describe, expect, it } from "vitest";
import { RenameBackoff } from "../src/rename-backoff.js";

describe("RenameBackoff", () => {
  it("does not offer a refused title again, lets another title through, and forgets after a success", () => {
    const b = new RenameBackoff();
    expect(b.allowed("t", "A")).toBe(true);
    b.failed("t", "A");
    expect(b.allowed("t", "A")).toBe(false);
    expect(b.allowed("t", "B")).toBe(true);
    expect(b.allowed("u", "A")).toBe(true);
    b.succeeded("t");
    expect(b.allowed("t", "A")).toBe(true);
  });
});
