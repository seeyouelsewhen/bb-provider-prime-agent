// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// A row as an earlier version of the plugin returned it (and bb may still hold): a free-text status, a model, no heartbeats, no modified.
const oldRow = {
  sessionHandle: "a",
  parentSessionHandle: null,
  status: "working",
  label: "old session",
  sessionId: "s",
  sessionFile: "/s.jsonl",
  cwd: "/w",
  model: "anthropic/m",
  cost: 1,
  hostId: "h",
};
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useRpcQuery: () => ({
    data: { sessions: [oldRow, { label: "no ids" }], errors: [] },
    error: null,
    isFetching: false,
    refetch: async () => {},
  }),
  useRpc: () => ({ call: async () => null }),
  useBbNavigate: () => ({ toThread: () => {} }),
  experimental_Icon: () => null,
}));
const { SessionsPage, readRows } = await import("../src/ui/sessions-page.js");

afterEach(cleanup);
describe("sessions page with rows cached by an older version", () => {
  it("renders a row without heartbeats, modified and a known status, and drops a row without ids", () => {
    render(<SessionsPage />);
    expect(screen.getByText("old session")).toBeTruthy();
    expect(screen.queryByText("no ids")).toBeNull();
  });
  it("fills the missing fields with their defaults", () => {
    expect(readRows([oldRow])[0]).toMatchObject({
      status: "inactive",
      lastActivityAt: null,
      heartbeats: { total: 0, active: 0 },
      threadId: null,
      lifecycle: "live",
      parentSessionId: null,
    });
  });
});
