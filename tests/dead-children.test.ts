import { describe, expect, it } from "vitest";
import { deadChildren, type ChildThreadRow } from "../src/dead-children.js";

const row = (id: string, status: string, sessionId = `s-${id}`): ChildThreadRow => ({
  id,
  status,
  title: `${id}: task`,
  prime: { sessionId, parentSessionId: "p" },
});
const NOW = 100 * 3600_000;

describe("child threads to replace", () => {
  it("are those in error whose subagent is still running, not replaced within ten minutes", () => {
    const children = [row("a", "error"), row("b", "idle"), row("c", "error"), row("d", "error")];
    const running = (id: string) => id !== "s-c";
    const last = (id: string) => (id === "s-d" ? NOW - 60_000 : undefined);
    expect(deadChildren(children, running, last, NOW).map((c) => c.id)).toEqual(["a"]);
    expect(deadChildren(children, running, last, NOW + 11 * 60_000).map((c) => c.id)).toEqual(["a", "d"]);
  });
});
