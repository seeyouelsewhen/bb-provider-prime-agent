import { describe, expect, it } from "vitest";
import type { DaemonClient } from "../src/bridge/daemon-client.js";
import { snapshot } from "../src/snapshot.js";

describe("snapshot", () => {
  it("keeps the parts the daemon answers when another part fails", async () => {
    const daemon = {
      request: async (command: { type: string }) => {
        if (command.type === "list")
          return { sessions: [{ sessionId: "s1", activeSessionId: "a1", sessionFile: "/nonexistent/s1.jsonl" }] };
        throw new Error(`${command.type} refused`);
      },
    } as unknown as DaemonClient;
    await expect(snapshot(daemon, "s1")).resolves.toEqual({
      heartbeats: { heartbeats: [] },
      schedules: { schedules: [] },
      usage: { rows: [] },
      harness: null,
    });
  });
});
