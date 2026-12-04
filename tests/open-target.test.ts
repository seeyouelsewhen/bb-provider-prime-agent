import { describe, expect, it } from "vitest";
import type { AppLineageRow } from "../src/panel-contract.js";
import { planOpen } from "../src/ui/open-target.js";

const row = (id: string, over: Partial<AppLineageRow> = {}): AppLineageRow => ({
  sessionId: id,
  parentSessionId: null,
  isSubagent: false,
  status: "idle",
  lifecycle: "live",
  label: id,
  sessionFile: `/s/${id}.jsonl`,
  cwd: "/w/app",
  cost: null,
  ownCost: null,
  lastActivityAt: null,
  created: null,
  attached: false,
  heartbeats: { total: 0, active: 0 },
  hostId: "h",
  threadId: null,
  project: { id: "p", name: "app", path: "/w/app", exact: true },
  homeLike: false,
  ...over,
});

describe("what a click on a session row does", () => {
  it("(a) goes to the thread the session already has", () => {
    const rows = [row("s", { threadId: "thr_1" })];
    expect(planOpen(rows[0]!, rows)).toEqual({ kind: "thread", row: rows[0], threadId: "thr_1", redirected: false });
  });
  it("(a) opens one when there is none, in a folder that is a bb project", () => {
    const rows = [row("s")];
    expect(planOpen(rows[0]!, rows)).toMatchObject({ kind: "open", redirected: false });
  });
  it("(b) opens a subagent through its own nested thread, else its parent's thread, never a thread of its own", () => {
    const parent = row("p", { threadId: "thr_p" });
    const child = row("c", { isSubagent: true, parentSessionId: "p" });
    const withThread = row("c2", { isSubagent: true, parentSessionId: "p", threadId: "thr_c2" });
    const grandchild = row("g", { isSubagent: true, parentSessionId: "c" });
    const rows = [parent, child, withThread, grandchild];
    expect(planOpen(withThread, rows)).toMatchObject({ kind: "thread", threadId: "thr_c2", redirected: false });
    expect(planOpen(child, rows)).toMatchObject({ kind: "thread", threadId: "thr_p", redirected: true });
    expect(planOpen(grandchild, rows)).toMatchObject({ kind: "thread", threadId: "thr_p", redirected: true });
  });
  it("(b) opens the top session of a subagent whose family has no thread yet, and says there is nothing to open for an orphan", () => {
    const parent = row("p");
    const child = row("c", { isSubagent: true, parentSessionId: "p" });
    expect(planOpen(child, [parent, child])).toMatchObject({ kind: "open", row: parent, redirected: true });
    const orphan = row("o", { isSubagent: true });
    expect(planOpen(orphan, [orphan])).toMatchObject({ kind: "unavailable" });
  });
  it("(c) asks which project to use when the folder is no project, also when a project above holds it", () => {
    for (const project of [null, { id: "p", name: "projects", path: "/w", exact: false }]) {
      const rows = [row("s", { project })];
      expect(planOpen(rows[0]!, rows)).toMatchObject({ kind: "choose", redirected: false });
    }
  });
  it("(c) still goes to an existing thread when the folder is not a project (its thread proves it was)", () => {
    const rows = [row("s", { project: null, threadId: "thr_1" })];
    expect(planOpen(rows[0]!, rows).kind).toBe("thread");
  });
  it("(e) opens a session another client is attached to like any other", () => {
    const rows = [row("s", { attached: true })];
    expect(planOpen(rows[0]!, rows)).toMatchObject({ kind: "open" });
  });
  it("has nothing to open for a session without a file or folder", () => {
    const rows = [row("s", { cwd: null })];
    expect(planOpen(rows[0]!, rows)).toMatchObject({ kind: "unavailable" });
  });
});
