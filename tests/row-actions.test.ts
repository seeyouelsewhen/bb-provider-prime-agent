import { describe, expect, it } from "vitest";
import type { AppLineageRow } from "../src/panel-contract.js";
import { outcome, renameAction, resumeCommand, stopOrDelete } from "../src/ui/row-actions.js";

const row = (over: Partial<AppLineageRow> = {}): AppLineageRow => ({
  sessionId: "s",
  parentSessionId: null,
  isSubagent: false,
  attention: null,
  workerId: null,
  childId: null,
  parentWorkerId: null,
  name: "",
  status: "inactive",
  lifecycle: "live",
  label: "the session",
  sessionFile: "/s/s.jsonl",
  cwd: "/w",
  cost: null,
  ownCost: null,
  lastActivityAt: null,
  created: null,
  attached: false,
  heartbeats: { total: 0, active: 0 },
  hostId: "h",
  threadId: null,
  project: null,
  homeLike: false,
  ...over,
});

// The rules are the prime TUI's (agents_view/delete.rs delete_arm_word / delete_action_for_selected, rename.rs rename_target).
describe("stop or delete a session", () => {
  it("archives a session with a loaded worker with kill, an idle one too, never deleting its file", () => {
    const idle = stopOrDelete(row({ workerId: "w1", status: "idle" }));
    expect(idle).toMatchObject({ action: { action: "archive", activeSessionId: "w1" }, confirm: null });
  });
  it("asks before archiving a running session or one with running subagents, and says how many stop", () => {
    expect(stopOrDelete(row({ workerId: "w1", status: "running" }))!.confirm).toMatchObject({ button: "Archive" });
    expect(stopOrDelete(row({ workerId: "w1", status: "idle" }), 3)!.confirm!.body).toContain("3 running subagents");
  });
  it("deletes the file of a session without a worker, after a confirm that says it can't be undone", () => {
    const plan = stopOrDelete(row());
    expect(plan).toMatchObject({
      action: { action: "deleteFile", sessionFile: "/s/s.jsonl" },
      label: "Delete session file…",
    });
    expect(plan!.confirm!.body).toContain("can't be undone");
  });
  it("deletes the file of an archived session too, and warns that a bb thread of it can no longer resume", () => {
    const plan = stopOrDelete(row({ lifecycle: "archived", threadId: "thr_1" }));
    expect(plan!.action.action).toBe("deleteFile");
    expect(plan!.confirm!.body).toContain("bb thread");
  });
  it("stops a running subagent and deletes an idle one, both through the parent's worker", () => {
    const running = stopOrDelete(row({ childId: "sub-1", parentWorkerId: "p1", status: "running", workerId: "c1" }));
    expect(running).toMatchObject({
      action: { action: "stopSubagent", parentActiveSessionId: "p1", childId: "sub-1" },
      label: "Stop subagent",
    });
    const idle = stopOrDelete(row({ childId: "sub-1", parentWorkerId: "p1", status: "idle", workerId: "c1" }));
    expect(idle).toMatchObject({
      action: { action: "deleteSubagent", parentActiveSessionId: "p1", childId: "sub-1" },
      label: "Delete subagent",
    });
  });
  it("cannot stop or delete a subagent whose parent has no loaded worker, and says why", () => {
    const plan = stopOrDelete(row({ childId: "sub-1", parentWorkerId: null }));
    expect(plan!.unavailable).toContain("parent");
  });
  it("offers nothing for a session with neither a worker nor a file", () => {
    expect(stopOrDelete(row({ sessionFile: null }))).toBeNull();
  });
});

describe("rename a session", () => {
  it("renames a loaded session through its worker and any other through its file", () => {
    expect(renameAction(row({ workerId: "w1" }), "n")).toMatchObject({
      action: "rename",
      activeSessionId: "w1",
      name: "n",
    });
    expect(renameAction(row(), "n")).toMatchObject({
      action: "rename",
      activeSessionId: null,
      sessionFile: "/s/s.jsonl",
    });
    expect(renameAction(row({ sessionFile: null }), "n")).toBeNull();
  });
});

describe("what the user is told", () => {
  it("says what the daemon reported, never the button's hope: a reply that changed nothing is a warning with its reason", () => {
    const action = { action: "stopSubagent", parentActiveSessionId: "p", childId: "c" } as const;
    expect(outcome(action, "x", { ok: true, message: "" })).toEqual({ tone: "success", text: "Stopped x" });
    expect(outcome(action, "x", { ok: false, message: "already finished" })).toEqual({
      tone: "warning",
      text: "Stop did not change anything: already finished",
    });
  });
  it("copies a resume command the prime CLI understands", () => {
    expect(resumeCommand(row())).toBe("prime-agent --resume s");
  });
});
