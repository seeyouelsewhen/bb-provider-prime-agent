// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

let goal: unknown = null;
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useThread: () => ({ thread: { providerId: "prime" } }),
  experimental_useRpcQuery: () => ({ data: goal, error: null, isFetching: false, refetch: () => {} }),
  useComposer: () => ({ scope: { kind: "thread", threadId: "t" } }),
  useRpc: () => ({ call: async () => null }),
  experimental_Icon: () => null,
  experimental_CollapsibleStackCard: ({ title, children }: { title: string; children: ReactNode }) => (
    <div>
      <h2>{title}</h2>
      {children}
    </div>
  ),
}));
const { GoalBanner } = await import("../src/composer-banners.js");
const base = { objective: "pong", tokenBudget: null, lastReason: null, lastError: null, continuationsUsed: 2 };

afterEach(cleanup);
describe("goal card", () => {
  it("shows the tokens and time in its title, also for a completed goal", () => {
    goal = { ...base, active: false, status: "complete", tokensUsed: 1234, timeUsedSeconds: 65 };
    render(<GoalBanner />);
    expect(screen.getByRole("heading").textContent).toBe("Goal complete · 1,234 tokens · 1m 05s");
    cleanup();
    goal = { ...base, active: false, status: "complete", tokensUsed: 0, timeUsedSeconds: 3 };
    render(<GoalBanner />);
    expect(screen.getByRole("heading").textContent).toBe("Goal complete · 3s");
  });
});
