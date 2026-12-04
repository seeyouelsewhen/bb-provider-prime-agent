import { describe, expect, it } from "vitest";
import type { DaemonClient } from "../src/bridge/daemon-client.js";
import { sessionGoal } from "../src/panel.js";

const goal = {
  active: true,
  status: "active",
  objective: "o",
  tokensUsed: 1,
  timeUsedSeconds: 40,
  continuationsUsed: 0,
};
const daemon = (reply: Record<string, unknown>) =>
  ({
    request: async (c: { type: string }) =>
      c.type === "list"
        ? { sessions: [{ sessionId: "unloaded" }, { sessionId: "s", activeSessionId: "a", sessionFile: "/f" }] }
        : c.type === "get_connection_state"
          ? reply
          : { goal: null },
  }) as unknown as DaemonClient;

describe("sessionGoal", () => {
  it("reads the goal from the connection state, with its time used; idle or absent is none", async () => {
    expect(await sessionGoal(daemon({ goal }), "s")).toMatchObject({ status: "active", timeUsedSeconds: 40 });
    expect(await sessionGoal(daemon({ goal: { ...goal, status: "idle" } }), "s")).toBeNull();
    expect(await sessionGoal(daemon({}), "s")).toBeNull();
  });
});
