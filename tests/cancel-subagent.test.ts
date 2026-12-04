import { describe, expect, it, vi } from "vitest";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useSidebarThreads: () => ({ threads: [] }),
  useRpc: () => ({}),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { cancelSubagentAction, isSubagentThread, type CancelData } from "../src/ui/cancel-subagent.js";
import { cancelSubagent } from "../src/panel.js";
import type { DaemonClient } from "../src/bridge/daemon-client.js";
import type { AgentRoster } from "../src/roster.js";

const thread = (over: object = {}) => ({
  providerId: "prime",
  parentThreadId: "thr_parent",
  originKind: null,
  originPluginId: "provider-prime",
  ...over,
});

describe("the Cancel subagent thread action", () => {
  it("is for the threads this provider made for subagents, not forks, other providers or root threads", () => {
    expect(isSubagentThread(thread())).toBe(true);
    expect(isSubagentThread(thread({ originKind: "fork", originPluginId: "promptsmith" }))).toBe(false);
    expect(isSubagentThread(thread({ providerId: "codex" }))).toBe(false);
    expect(isSubagentThread(thread({ parentThreadId: null }))).toBe(false);
  });

  it("is hidden elsewhere, and its one choice is the confirmation: nothing is called without it", async () => {
    const call = vi.fn().mockResolvedValue(null);
    const data: CancelData = { subagents: new Set(["thr_kid"]), call };
    expect(cancelSubagentAction("thr_root", data)).toBeNull();
    const action = cancelSubagentAction("thr_kid", data)!;
    expect(action).toMatchObject({ label: "Cancel subagent", variant: "destructive" });
    await action.run({});
    expect(call).not.toHaveBeenCalled();
    await action.run({ value: "cancel" });
    expect(call).toHaveBeenCalledWith("cancelSubagent", { threadId: "thr_kid" });
    expect(toast.success).toHaveBeenCalled();
  });

  it("says what went wrong when the daemon refuses", async () => {
    const data: CancelData = { subagents: new Set(["thr_kid"]), call: vi.fn().mockRejectedValue(new Error("nope")) };
    await cancelSubagentAction("thr_kid", data)!.run({ value: "cancel" });
    expect(toast.error).toHaveBeenCalledWith("Couldn't cancel the subagent", { description: "nope" });
  });
});

describe("cancelling a subagent on the host", () => {
  const roster = (summary: object | undefined) =>
    ({ rowOf: () => (summary ? { summary } : undefined) }) as unknown as AgentRoster;

  it("sends cancel_rlm_child to the parent's worker with the child id", async () => {
    const request = vi.fn().mockResolvedValue({ cancelled: true });
    await cancelSubagent(
      { request } as unknown as DaemonClient,
      roster({ rlmChildId: "sub-1", parentActiveSessionId: "act-parent" }),
      "01a2-kid",
    );
    expect(request).toHaveBeenCalledWith({ type: "cancel_rlm_child", activeSessionId: "act-parent", childId: "sub-1" });
  });

  it("refuses a session that is not a subagent, and reports a cancel the daemon did not do", async () => {
    const request = vi.fn().mockResolvedValue({ cancelled: false, reason: "already finished" });
    await expect(cancelSubagent({ request } as unknown as DaemonClient, roster({}), "s")).rejects.toThrow(
      "not a subagent",
    );
    expect(request).not.toHaveBeenCalled();
    await expect(
      cancelSubagent(
        { request } as unknown as DaemonClient,
        roster({ rlmChildId: "c", parentActiveSessionId: "p" }),
        "s",
      ),
    ).rejects.toThrow("already finished");
  });
});
