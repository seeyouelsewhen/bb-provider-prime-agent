// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const states = new Map<string, unknown>();
const reads = new Map<string, unknown>();
const readCalls: { method: string; enabled?: boolean }[] = [];
const refetch = vi.fn(async () => {});
const call = vi.fn(async () => null);
const openTab = vi.fn();
let provider = "prime";
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useThread: () => ({ thread: { providerId: provider } }),
  experimental_useThreadExtensionState: (_thread: string, kind: string) => states.get(kind) ?? null,
  experimental_useRpcQuery: (options: { method: string; enabled?: boolean }) => {
    readCalls.push(options);
    return {
      data: options.enabled === false ? undefined : reads.get(options.method),
      error: null,
      isFetching: false,
      refetch,
    };
  },
  useRpc: () => ({ call }),
  experimental_useAppPanel: () => ({ openTab }),
  experimental_DetailRow: ({ label, children }: { label: string; children: ReactNode }) => (
    <div>
      {label}: {children}
    </div>
  ),
  experimental_InfoSection: ({ label, count, children }: { label: string; count?: number; children: ReactNode }) => (
    <section aria-label={label}>
      {label} {count}
      {children}
    </section>
  ),
  experimental_InfoList: ({ items, renderItem }: { items: unknown[]; renderItem: (i: unknown) => ReactNode }) => (
    <ul>
      {items.map((item, i) => (
        <li key={i}>{renderItem(item)}</li>
      ))}
    </ul>
  ),
  experimental_InfoListRow: ({
    name,
    context,
    trailing,
  }: {
    name: ReactNode;
    context?: string;
    trailing?: ReactNode;
  }) => (
    <div>
      {name} {context} {trailing}
    </div>
  ),
  experimental_Icon: () => null,
  experimental_SourceCode: () => null,
  experimental_THREAD_INFO_SECTION_GROUPS: { related: "related" },
}));
const { HeartbeatsInfo, SchedulesInfo, SessionRows, SystemPromptTab } = await import("../src/ui/info.js");
const { HarnessTab } = await import("../src/ui/harness-tab.js");

const props = { threadId: "t", projectId: "p", environment: null };
const heartbeat = {
  id: "h1",
  status: "active",
  label: "pulse",
  prompt: "p",
  schedule: "every 5 minutes",
  nextRunAt: null,
  lastRunAt: null,
  runCount: 0,
};
const usageRow = (over: object) => ({
  id: "r",
  depth: 0,
  label: "Root",
  status: "idle",
  model: null,
  ownTokens: 1,
  ownCost: 0.1,
  totalTokens: 1,
  totalCost: 0.5,
  contextPercent: null,
  ...over,
});

beforeEach(() => {
  states.clear();
  reads.clear();
  readCalls.length = 0;
  provider = "prime";
  refetch.mockClear();
  call.mockClear();
  openTab.mockClear();
});
afterEach(cleanup);

describe("schedules in the Info tab", () => {
  it("lists the session's scheduled jobs, read only, and is hidden without any or for another provider", () => {
    states.set("schedules", { schedules: [{ ...heartbeat, id: "s1", label: "daily report", schedule: "0 9 * * *" }] });
    const { container } = render(<SchedulesInfo {...props} />);
    expect(container.textContent).toContain("Schedules");
    expect(container.textContent).toContain("daily report");
    expect(screen.queryByRole("switch")).toBeNull();
    cleanup();
    states.set("schedules", { schedules: [] });
    expect(render(<SchedulesInfo {...props} />).container.textContent).toBe("");
    cleanup();
    states.set("schedules", { schedules: [heartbeat] });
    provider = "codex";
    expect(render(<SchedulesInfo {...props} />).container.textContent).toBe("");
  });
});

describe("heartbeats in the Info tab", () => {
  it("pause a running heartbeat with its switch", async () => {
    states.set("heartbeats", { heartbeats: [heartbeat] });
    render(<HeartbeatsInfo {...props} />);
    await act(async () => fireEvent.click(screen.getByRole("switch")));
    expect(call).toHaveBeenCalledWith("heartbeatManage", { threadId: "t", jobId: "h1", action: "pause" });
    expect(refetch).not.toHaveBeenCalled();
  });
  it("show nothing for another provider's thread or without heartbeats", () => {
    states.set("heartbeats", { heartbeats: [heartbeat] });
    provider = "codex";
    const { container } = render(<HeartbeatsInfo {...props} />);
    expect(container.textContent).toBe("");
    cleanup();
    provider = "prime";
    states.set("heartbeats", { heartbeats: [] });
    expect(render(<HeartbeatsInfo {...props} />).container.textContent).toBe("");
  });
  it("read the daemon while no bridge is attached, and read again after an action there", async () => {
    states.set("link", { attached: false });
    states.set("heartbeats", { heartbeats: [] });
    reads.set("snapshot", {
      heartbeats: { heartbeats: [{ ...heartbeat, status: "paused" }] },
      usage: { rows: [] },
      harness: null,
    });
    render(<HeartbeatsInfo {...props} />);
    expect(screen.getByText(/paused/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("switch")));
    expect(call).toHaveBeenCalledWith("heartbeatManage", { threadId: "t", jobId: "h1", action: "resume" });
    expect(refetch).toHaveBeenCalledTimes(1);
  });
  it("do not read the snapshot for a thread whose bridge has not said anything yet", () => {
    render(<HeartbeatsInfo {...props} />);
    expect(readCalls.filter((c) => c.method === "snapshot").every((c) => c.enabled === false)).toBe(true);
  });
});

describe("session rows in the Info tab", () => {
  it("show the cost with subagents, the MCP connections and the harness, each only when there is something", () => {
    reads.set("sessionStats", { sessionId: "01a23b6e-ece6", sessionFile: "/s.jsonl" });
    reads.set("mcpConnections", { connected: [{ server: "a", label: "A", transport: "http" }] });
    states.set("usage", { rows: [usageRow({ totalCost: 0.547 }), usageRow({ id: "c", depth: 1 })] });
    states.set("harness", { titles: { memory: ["a", "b"] }, refinements: 1, recent: [] });
    render(<SessionRows {...props} />);
    expect(screen.getByText(/\$0\.55 incl\. subagents/)).toBeTruthy();
    expect(screen.getByText("1 connected")).toBeTruthy();
    fireEvent.click(screen.getByText(/2 entries · 1 refinement/));
    expect(openTab).toHaveBeenCalled();
    cleanup();
    states.set("usage", { rows: [usageRow({ totalCost: 0.5 })] });
    render(<SessionRows {...props} />);
    expect(screen.getByText("$0.50")).toBeTruthy();
    cleanup();
    states.clear();
    reads.delete("mcpConnections");
    render(<SessionRows {...props} />);
    expect(screen.queryByText(/subagents/)).toBeNull();
    expect(screen.queryByText(/connected/)).toBeNull();
    expect(screen.queryByText(/Harness/)).toBeNull();
  });
});

describe("system prompt tab", () => {
  it("says it is loading until the prompt arrives", () => {
    render(<SystemPromptTab threadId="t" />);
    expect(screen.getByText(/Loading the system prompt/)).toBeTruthy();
  });
});

describe("harness tab", () => {
  it("rolls a refinement back after the user confirms", async () => {
    states.set("harness", {
      titles: { memory: ["a"] },
      refinements: 1,
      recent: [{ id: "refine_1", trigger: "t", changes: 2 }],
    });
    render(<HarnessTab threadId="t" />);
    fireEvent.click(screen.getByText("Roll back…"));
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Roll back" })));
    expect(call).toHaveBeenCalledWith("harnessRollback", { threadId: "t", refinementId: "refine_1" });
  });
});
