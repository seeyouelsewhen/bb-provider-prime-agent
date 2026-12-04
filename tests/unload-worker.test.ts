import { describe, expect, it } from "vitest";
import { unloadWorker } from "../src/unload-worker.js";

const row = (extra: Record<string, unknown> = {}) => ({ sessionId: "S", activeSessionId: "A", ...extra });
function daemon(lists: Record<string, unknown>[][]) {
  const sent: Record<string, unknown>[] = [];
  const out = {
    sent,
    waits: 0,
    nextFrame: async () => {
      out.waits++;
      return undefined;
    },
    request: async (command: Record<string, unknown>) => {
      sent.push(command);
      return command.type === "list" ? { sessions: lists.shift() ?? [] } : undefined;
    },
  };
  return out;
}

describe("unloadWorker", () => {
  it("kills an idle, unattached worker", async () => {
    const d = daemon([[row({ attachedClients: 0, activity: "idle" })]]);
    expect(await unloadWorker(d, "S")).toBe(true);
    expect(d.sent).toEqual([{ type: "list" }, { type: "kill", activeSessionId: "A" }]);
  });
  it("waits while a client is attached or a turn runs, then kills", async () => {
    const d = daemon([
      [row({ attachedClients: 1 })],
      [row({ activity: "working" })],
      [row({ attachedClients: 0, activity: "idle" })],
    ]);
    expect(await unloadWorker(d, "S", { waitMs: 0 })).toBe(true);
    expect(d.sent.filter((c) => c.type === "kill")).toHaveLength(1);
    expect(d.waits).toBe(2);
  });
  it("is done when the worker is already gone, and gives up after its tries", async () => {
    expect(await unloadWorker(daemon([[]]), "S")).toBe(true);
    const stuck = daemon(Array.from({ length: 3 }, () => [row({ attachedClients: 1 })]));
    expect(await unloadWorker(stuck, "S", { tries: 3, waitMs: 0 })).toBe(false);
    expect(stuck.sent.some((c) => c.type === "kill")).toBe(false);
  });
});
