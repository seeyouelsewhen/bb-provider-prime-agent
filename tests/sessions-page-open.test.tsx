// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let rows: object[] = [];
let projectList: object[] = [];
const call = vi.fn(async () => ({ threadId: "thr_new", created: true }));
const toThread = vi.fn();
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useRpcQuery: (options: { method: string }) => ({
    data: options.method === "bbProjects" ? projectList : { sessions: rows, errors: [] },
    error: null,
    isFetching: false,
    refetch: async () => {},
  }),
  useRpc: () => ({ call }),
  useBbNavigate: () => ({ toThread }),
  experimental_Icon: () => null,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
const { SessionsPage } = await import("../src/ui/sessions-page.js");

const row = (id: string, over: object = {}) => ({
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
beforeEach(() => {
  call.mockClear();
  toThread.mockClear();
});
afterEach(cleanup);
const click = (label: string, init: object = {}) =>
  act(async () => void fireEvent.click(screen.getByText(label), init));

describe("the Archived section", () => {
  beforeEach(() => sessionStorage.clear());
  it("starts folded, draws no row of it until opened, and stays as the user left it", async () => {
    rows = [row("live-one"), row("old-one", { lifecycle: "archived" })];
    const view = render(<SessionsPage />);
    expect(screen.queryByText("Archived 1")).toBeNull();
    expect(screen.getByText("Archived · 1")).toBeTruthy();
    expect(screen.queryByText("old-one")).toBeNull();
    await act(async () => void fireEvent.click(screen.getByText("Archived · 1")));
    expect(screen.getByText("old-one")).toBeTruthy();
    view.unmount();
    render(<SessionsPage />);
    expect(screen.getByText("old-one")).toBeTruthy();
  });
  it("is searched with the rest: a hit shows its state in the flat results", async () => {
    rows = [row("live-one"), row("old-one", { lifecycle: "archived" })];
    render(<SessionsPage />);
    await act(
      async () => void fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "old-one" } }),
    );
    expect(screen.getByText("old-one")).toBeTruthy();
    expect(screen.getByText("archived")).toBeTruthy();
  });
});

describe("the row menu", () => {
  it("runs the chosen entry only: a click inside the menu does not also open the row", async () => {
    rows = [row("menu-row", { workerId: "w1", name: "old name" })];
    render(<SessionsPage />);
    await act(
      async () =>
        void fireEvent.pointerDown(screen.getByLabelText("Actions for menu-row"), { button: 0, pointerType: "mouse" }),
    );
    await act(async () => void fireEvent.click(await screen.findByText("Rename…")));
    expect(await screen.findByText("Rename session")).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
    expect(toThread).not.toHaveBeenCalled();
  });
  it("renames a loaded session through its worker and tells what the daemon said", async () => {
    rows = [row("menu-row", { workerId: "w1", name: "old name" })];
    call.mockResolvedValueOnce({ ok: true, message: "" } as never);
    render(<SessionsPage />);
    await act(
      async () =>
        void fireEvent.pointerDown(screen.getByLabelText("Actions for menu-row"), { button: 0, pointerType: "mouse" }),
    );
    await act(async () => void fireEvent.click(await screen.findByText("Rename…")));
    const input = await screen.findByLabelText("Session name");
    await act(async () => void fireEvent.change(input, { target: { value: "new name" } }));
    await act(async () => void fireEvent.click(screen.getByText("Rename")));
    expect(call).toHaveBeenCalledWith(
      "sessionAction",
      expect.objectContaining({ action: "rename", activeSessionId: "w1", name: "new name", hostId: "h" }),
    );
  });
});

const noUndefined = (value: unknown): boolean =>
  value === undefined
    ? false
    : value !== null && typeof value === "object"
      ? Object.values(value).every(noUndefined)
      : true;

describe("what the page sends to the server", () => {
  it("is JSON on every path to openInBb: no key is undefined", async () => {
    rows = [
      row("existing", { threadId: "thr_1" }),
      row("direct"),
      row("elsewhere", { project: null, cwd: "/Users/me/projects", homeLike: false }),
    ];
    projectList = [{ projectId: "p2", name: "scratch", hostId: "h", path: "/s" }];
    render(<SessionsPage />);
    await click("existing");
    await click("direct");
    await click("elsewhere");
    await act(async () => void fireEvent.click(await screen.findByText("Add projects as a bb project")));
    for (const [, input] of call.mock.calls as unknown as [string, unknown][]) expect(noUndefined(input)).toBe(true);
    expect(call.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
  it("offers adding a folder that is not a home directory when no project holds it", async () => {
    rows = [row("elsewhere", { project: null, cwd: "/Users/me/projects", homeLike: false })];
    projectList = [];
    render(<SessionsPage />);
    await click("elsewhere");
    expect(await screen.findByText("Open in which bb project?")).toBeTruthy();
    expect(screen.getByText("Add projects as a bb project")).toBeTruthy();
  });
});

describe("opening a session from the sessions page", () => {
  it("(a)(d) a click anywhere on a row with a thread goes to that thread; cmd-click opens it in a split", async () => {
    rows = [row("with-thread", { threadId: "thr_1" })];
    render(<SessionsPage />);
    await click("with-thread");
    expect(toThread).toHaveBeenLastCalledWith("thr_1", undefined);
    await click("with-thread", { metaKey: true });
    expect(toThread).toHaveBeenLastCalledWith("thr_1", { split: true });
    // The server is told too, so an archived thread comes back; the page did not wait for it.
    expect(call).toHaveBeenCalledWith("openInBb", expect.objectContaining({ sessionId: "with-thread" }));
  });
  it("(a) two quick clicks on a session without a thread ask for one thread", async () => {
    rows = [row("fresh")];
    let finish!: () => void;
    call.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ threadId: "thr_new", created: true }))),
    );
    render(<SessionsPage />);
    await click("fresh");
    await click("fresh");
    await act(async () => finish());
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("openInBb", expect.objectContaining({ sessionId: "fresh", addProject: false }));
    expect(toThread).toHaveBeenCalledWith("thr_new");
  });
  it("(b) a subagent opens through its parent's thread, expanded from the parent row", async () => {
    rows = [row("parent", { threadId: "thr_p" }), row("kid", { isSubagent: true, parentSessionId: "parent" })];
    render(<SessionsPage />);
    await act(async () => void fireEvent.click(screen.getByLabelText("Expand subagents")));
    await click("kid");
    expect(toThread).toHaveBeenLastCalledWith("thr_p", undefined);
    expect(call).toHaveBeenCalledWith("openInBb", expect.objectContaining({ sessionId: "parent" }));
    expect(call).not.toHaveBeenCalledWith("openInBb", expect.objectContaining({ sessionId: "kid" }));
  });
  it("(c) a folder that is no project asks which project to use: the one holding it, another, or the folder itself", async () => {
    rows = [
      row("elsewhere", {
        project: { id: "p1", name: "projects", path: "/w", exact: false },
        cwd: "/w/other",
      }),
    ];
    projectList = [
      { projectId: "p1", name: "projects", hostId: "h", path: "/w" },
      { projectId: "p2", name: "scratch", hostId: "h", path: "/s" },
    ];
    render(<SessionsPage />);
    await click("elsewhere");
    expect(call).not.toHaveBeenCalled();
    expect(await screen.findByText("Open in which bb project?")).toBeTruthy();
    expect(screen.getByText("Add other as a bb project")).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByText("scratch")));
    expect(call).toHaveBeenCalledWith(
      "openInBb",
      expect.objectContaining({ sessionId: "elsewhere", projectId: "p2", addProject: false }),
    );
  });
  it("(c) offers the nearest project first, and adding the folder when it is not a home directory", async () => {
    rows = [row("elsewhere", { project: { id: "p1", name: "projects", path: "/w", exact: false }, cwd: "/w/other" })];
    projectList = [];
    render(<SessionsPage />);
    await click("elsewhere");
    await act(async () => void fireEvent.click(await screen.findByText("Add other as a bb project")));
    expect(call).toHaveBeenCalledWith("openInBb", expect.objectContaining({ addProject: true }));
  });
  it("(c) never offers to add a home directory as a project", async () => {
    rows = [row("home", { project: null, cwd: "/Users/me", homeLike: true })];
    projectList = [{ projectId: "p2", name: "scratch", hostId: "h", path: "/s" }];
    render(<SessionsPage />);
    await click("home");
    expect(await screen.findByText("Open in which bb project?")).toBeTruthy();
    expect(screen.queryByText(/as a bb project$/)).toBeNull();
    expect(screen.getByText("scratch")).toBeTruthy();
  });
  it("(c) says before the click that the folder is not a project", () => {
    rows = [row("elsewhere", { project: null, cwd: "/w/other" })];
    render(<SessionsPage />);
    expect(screen.getByRole("treeitem").getAttribute("title")).toContain("not a bb project");
  });
  it("(e) a session another client is attached to opens like any other, with an attached chip", async () => {
    rows = [row("shared", { attached: true })];
    render(<SessionsPage />);
    expect(screen.getByText("attached")).toBeTruthy();
    await click("shared");
    expect(call).toHaveBeenCalledWith("openInBb", expect.objectContaining({ sessionId: "shared" }));
  });
  it("shows an in-bb chip on a session that has a thread", () => {
    rows = [row("with-thread", { threadId: "thr_1" })];
    render(<SessionsPage />);
    expect(screen.getByText("in bb")).toBeTruthy();
  });
});
