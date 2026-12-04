import { describe, expect, it } from "vitest";
import type { AppLineageRow } from "../src/panel-contract.js";
import { searchResults, sectionsOf, subagentsOf } from "../src/ui/session-list.js";
import { heartbeatBadge, indicator } from "../src/ui/sessions-page.js";

const session = (
  handle: string,
  parent: string | null,
  label: string,
  over: Partial<AppLineageRow> = {},
): AppLineageRow => ({
  sessionId: handle,
  parentSessionId: parent,
  isSubagent: parent !== null,
  attention: null,
  workerId: null,
  childId: null,
  parentWorkerId: null,
  name: "",
  status: "idle",
  lifecycle: "live",
  heartbeats: { total: 0, active: 0 },
  label,
  sessionFile: null,
  cwd: null,
  cost: null,
  ownCost: null,
  lastActivityAt: null,
  created: null,
  attached: false,
  hostId: "h",
  threadId: null,
  project: null,
  homeLike: false,
  ...over,
});
const titles = (nodes: { row: AppLineageRow }[]) => nodes.map((n) => n.row.label);

// The cases follow the prime TUI's own (agents_view_state.rs rows_sort_by_section_then_recency, agents_view_forest tests).
describe("sessions page sections", () => {
  it("groups Running, Idle, Inactive in that order whatever the input order, and hides an empty section", () => {
    const rows = [
      session("a", null, "gone", { status: "inactive" }),
      session("b", null, "waiting"),
      session("c", null, "working", { status: "running" }),
    ];
    expect(sectionsOf(rows).map((g) => g.section)).toEqual(["running", "idle", "inactive"]);
    expect(sectionsOf(rows.slice(0, 2)).map((g) => g.section)).toEqual(["idle", "inactive"]);
    expect(sectionsOf([])).toEqual([]);
  });
  it("orders a section by last activity, newest first, with a session that has a running subagent before the others", () => {
    const rows = [
      session("old", null, "old", { lastActivityAt: "2024-01-01T00:00:00Z" }),
      session("new", null, "new", { lastActivityAt: "2025-01-01T00:00:00Z" }),
      session("busy", null, "busy", { lastActivityAt: "2023-01-01T00:00:00Z" }),
      session("kid", "busy", "kid", { status: "running" }),
    ];
    expect(titles(sectionsOf(rows)[0]!.nodes)).toEqual(["busy", "new", "old"]);
  });
  it("orders Running by creation, newest first, and breaks ties by title, then id", () => {
    const rows = [
      session("1", null, "b", { status: "running", created: "2024-01-01T00:00:00Z" }),
      session("2", null, "a", { status: "running", created: "2025-01-01T00:00:00Z" }),
      session("3", null, "a", { status: "running", created: "2024-01-01T00:00:00Z" }),
    ];
    expect(sectionsOf(rows)[0]!.nodes.map((n) => n.row.sessionId)).toEqual(["2", "3", "1"]);
  });
  it("nests a subagent under its parent with the TUI's counts: every descendant, and how many run", () => {
    const rows = [
      session("p", null, "parent"),
      session("c", "p", "worker one", { status: "running" }),
      session("gc", "c", "grandchild", { status: "running" }),
      session("i", "p", "worker two"),
    ];
    const [{ nodes }] = sectionsOf(rows);
    expect(titles(nodes)).toEqual(["parent"]);
    expect([nodes[0]!.descendants, nodes[0]!.runningDescendants]).toEqual([3, 2]);
    expect(nodes[0]!.children.find((c) => c.row.sessionId === "c")!.descendants).toBe(1);
    expect(sectionsOf(rows.slice(0, 2))[0]!.nodes[0]!.descendants).toBe(1);
  });
  it("opens a parent's subagents with the running ones first and the others after, each once", () => {
    const rows = [session("p", null, "parent")];
    for (let n = 1; n <= 3; n++) rows.push(session(`i${n}`, "p", `old ${n}`, { status: "inactive" }));
    rows.push(session("r", "p", "runner", { status: "running" }));
    const parent = sectionsOf(rows)[0]!.nodes[0]!;
    const opened = titles(subagentsOf(parent));
    expect(opened[0]).toBe("runner");
    expect(opened).toHaveLength(4);
    expect(new Set(opened).size).toBe(4);
  });
  it("lists a session whose parent is not listed as a root", () => {
    expect(titles(sectionsOf([session("o", "gone", "orphan")])[0]!.nodes)).toEqual(["orphan"]);
  });
});

describe("sessions page needs-attention section", () => {
  it("lists a failed, recovering or quota-parked session first, above Running, and draws it by what is wrong", () => {
    const rows = [
      session("a", null, "working", { status: "running" }),
      session("b", null, "broken", { attention: "failed" }),
    ];
    expect(sectionsOf(rows).map((g) => g.section)).toEqual(["attention", "running"]);
    expect(indicator("idle", "failed")).toEqual({ tone: "destructive", pulse: false });
    expect(indicator("idle", "recovering")).toEqual({ tone: "warning", pulse: false });
    expect(indicator("idle", "parked")).toEqual({ tone: "warning", pulse: false });
  });
});

describe("sessions page archived sessions", () => {
  const rows = [
    session("live", null, "live"),
    session("stopped", null, "stopped", { lifecycle: "archived" }),
    session("kid", "stopped", "orphaned kid"),
  ];
  it("lists them in the last section, Archived, with the subagents of a stopped session nested under it", () => {
    const groups = sectionsOf(rows);
    expect(groups.map((g) => g.section)).toEqual(["idle", "archived"]);
    expect(titles(groups[1]!.nodes)).toEqual(["stopped"]);
    expect(titles(groups[1]!.nodes[0]!.children)).toEqual(["orphaned kid"]);
  });
  it("keeps a session's row identity by its durable id when the parent's worker comes and goes", () => {
    const parent = session("p", null, "p");
    const child = session("c", "p", "c");
    expect(sectionsOf([parent, child])[0]!.nodes[0]!.children[0]!.row.sessionId).toBe("c");
    expect(sectionsOf([{ ...parent, status: "inactive" }, child])[0]!.nodes[0]!.children[0]!.row.sessionId).toBe("c");
  });
  it("finds an archived session in a search, after the matches that are not", () => {
    const found = [session("a", null, "sweep one", { lifecycle: "archived" }), session("b", null, "sweep two")];
    expect(searchResults(found, "sweep").map((r) => r.label)).toEqual(
      ["sweep one", "sweep two"].sort((x, y) => x.localeCompare(y)),
    );
    expect(searchResults(found, "sweep one")[0]!.lifecycle).toBe("archived");
  });
});

describe("sessions page search", () => {
  it("is one flat run ranked by relevance, the ancestors of hits sinking last", () => {
    const rows = [
      session("orch", null, "zebra worker", { status: "running" }),
      session("kid", "orch", "policy sweep", { status: "running" }),
      session("cache", null, "sweep cache"),
      session("weep", null, "siberian weeping pine"),
    ];
    expect(searchResults(rows, "sweep").map((r) => r.label)).toEqual([
      "sweep cache",
      "policy sweep",
      "siberian weeping pine",
      "zebra worker",
    ]);
  });
  it("breaks equal scores by recency, not by section", () => {
    const rows = [
      session("old", null, "sweep alpha", {
        status: "running",
        lastActivityAt: "2024-01-01T00:00:00Z",
        created: "2024-01-01T00:00:00Z",
      }),
      session("new", null, "sweep beta", { lastActivityAt: "2025-01-01T00:00:00Z", created: "2025-01-01T00:00:00Z" }),
    ];
    expect(searchResults(rows, "sweep").map((r) => r.label)).toEqual(["sweep beta", "sweep alpha"]);
  });
  it("matches the name, the durable id and the cwd, not anything else", () => {
    const rows = [session("a", null, "RoSTER worker", { sessionId: "sess-alpha", cwd: "/home/u/API-server" })];
    for (const query of ["roster", "sess-al", "api-server", "rtwr"]) expect(searchResults(rows, query)).toHaveLength(1);
    expect(searchResults(rows, "deploy")).toEqual([]);
  });
});

describe("sessions page rows", () => {
  it("draws each agent state like the TUI: running pulses green, idle is amber, inactive is grey", () => {
    expect(indicator("running")).toEqual({ tone: "success", pulse: true });
    expect(indicator("idle")).toEqual({ tone: "warning", pulse: false });
    expect(indicator("inactive")).toEqual({ tone: "neutral", pulse: false });
  });
  it("shows the heartbeat badge green while a job is active, amber when all are paused, and nothing without jobs", () => {
    expect(heartbeatBadge({ total: 2, active: 1 })).toEqual({ text: "◷ 2", tone: "text-success" });
    expect(heartbeatBadge({ total: 1, active: 0 })).toEqual({ text: "◷ 1", tone: "text-warning" });
    expect(heartbeatBadge({ total: 0, active: 0 })).toBeNull();
  });
});
