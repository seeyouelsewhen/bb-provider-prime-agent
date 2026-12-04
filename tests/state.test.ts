import { describe, expect, it } from "vitest";
import { DaemonEventAdapter } from "../src/bridge/daemon-events.js";
import type { SessionEvent } from "../src/bridge/daemon-client.js";
import { PrimeEventTranslator } from "../src/delta-translation.js";
import {
  goalState,
  heartbeatName,
  harnessSummary,
  quotaPark,
  quotaState,
  resumeSessionPath,
  ownsSessionName,
  threadIsGone,
} from "../src/state.js";

const frame = (event: Record<string, unknown> & { type: string }, sequence = 1): SessionEvent => ({
  activeSessionId: "s",
  event,
  meta: { sequence, cursor: { generation: "g", sequence } },
});
const goal = {
  active: true,
  status: "active",
  goalId: "g1",
  objective: "test goal",
  tokensUsed: 12,
  timeUsedSeconds: 3,
  continuationsUsed: 0,
  updatedAt: 1,
};

describe("extension.state payloads", () => {
  it("drops unknown goal keys, nulls optionals and reports an idle goal as null", () => {
    expect(goalState(goal)).toEqual({
      kind: "extension.state",
      extensionKind: "provider-prime/goal",
      payload: {
        active: true,
        status: "active",
        objective: "test goal",
        tokenBudget: null,
        tokensUsed: 12,
        timeUsedSeconds: 3,
        continuationsUsed: 0,
        lastReason: null,
        lastError: null,
      },
    });
    expect(
      goalState({ active: false, status: "idle", tokensUsed: 0, timeUsedSeconds: 0, continuationsUsed: 0 }),
    ).toMatchObject({ payload: null });
  });
  it("recognises the quota park message and maps it to blocked rate limits", () => {
    const park = quotaPark(
      "Aborted. Session parked until 2026-12-03T06:00:00Z and will resume automatically (retry.provider.waitForUsage.pauseUntilReset): 429 rate limit",
    );
    expect(park).toMatchObject({ parked: true, resumeAt: "2026-12-03T06:00:00Z" });
    expect(quotaPark("plain failure")).toBeNull();
    const [state, limits] = quotaState(park);
    expect(state).toMatchObject({ extensionKind: "provider-prime/quota", payload: { parked: true } });
    expect(limits).toMatchObject({
      kind: "provider.rateLimits",
      rateLimits: {
        status: "blocked",
        windows: [{ resetsAtMs: Date.parse("2026-12-03T06:00:00Z"), status: "blocked" }],
      },
    });
    expect(quotaState(null)[1]).toMatchObject({ rateLimits: { status: "allowed", windows: [] } });
  });
});

describe("adapter session-state cases", () => {
  it("emits goal deltas outside a run and parks/unparks on auto_retry_end/agent_start", () => {
    const adapter = new DaemonEventAdapter(),
      translator = new PrimeEventTranslator();
    const run = (f: SessionEvent) => adapter.apply(f).flatMap((e) => translator.translate(e));
    expect(run(frame({ type: "goal_update", goal }))).toMatchObject([
      { kind: "extension.state", extensionKind: "provider-prime/goal" },
    ]);
    run(frame({ type: "agent_start" }, 2));
    const parked = run(
      frame(
        {
          type: "auto_retry_end",
          success: false,
          attempt: 3,
          finalError: "x. Session parked until 2026-12-03T06:00:00Z and will resume automatically (r): e",
        },
        3,
      ),
    );
    expect(parked.map((d) => d.kind)).toEqual(["extension.state", "provider.rateLimits"]);
    run(frame({ type: "agent_end" }, 4));
    const resumed = run(frame({ type: "agent_start" }, 5));
    expect(resumed.map((d) => d.kind)).toEqual(["extension.state", "provider.rateLimits", "turn.open"]);
    expect(resumed[0]).toMatchObject({ payload: { parked: false } });
  });
  it("hydrates the attach snapshot goal and keeps child streams from publishing session state", () => {
    const adapter = new DaemonEventAdapter();
    expect(adapter.hydrate({ isStreaming: false, goal }, "attach:0").map((e) => e.type)).toEqual(["delta"]);
    expect(new PrimeEventTranslator("child").translate({ type: "delta", delta: goalState(goal) })).toEqual([]);
  });
});

describe("heartbeatName", () => {
  it("uses the label, else the prompt's first line cut to 40 characters, else a plain word", () => {
    expect(heartbeatName({ label: "pulse", prompt: "check" })).toBe("pulse");
    expect(heartbeatName({ label: null, prompt: "  check the build\nthen report" })).toBe("check the build");
    expect(heartbeatName({ label: null, prompt: "a".repeat(60) })).toBe(`${"a".repeat(39)}…`);
    expect(heartbeatName({ label: null, prompt: "  \n" })).toBe("Heartbeat");
  });
});

describe("resumed session metadata", () => {
  it("reads the session file a thread resumes and ignores child-thread metadata", () => {
    expect(resumeSessionPath({ prime: { resumeSessionPath: "/s.jsonl" } })).toBe("/s.jsonl");
    expect(ownsSessionName({ prime: { resumeSessionPath: "/s.jsonl" } })).toBe(false);
    expect(ownsSessionName({})).toBe(true);
    expect(threadIsGone(new Error("HTTP 404: Thread not found"))).toBe(true);
    expect(threadIsGone(new Error("HTTP 500: boom"))).toBe(false);
    expect(resumeSessionPath({ prime: { sessionId: "a", parentSessionId: "b" } })).toBeNull();
    expect(resumeSessionPath(undefined)).toBeNull();
  });
});

describe("file-backed state", () => {
  it("summarises harness_state.json", () => {
    expect(
      harnessSummary({
        schema: 1,
        entries: { prompt: { a: { id: "a", title: "A" } }, memory: {}, skill: { b: { title: "B" } } },
        refinements: [
          { id: "refine_1", trigger: "first", changes: ["a", "b"] },
          { id: "refine_2", trigger: "second", changes: [] },
        ],
      }),
    ).toEqual({
      titles: { prompt: ["A"], memory: [], skill: ["B"] },
      refinements: 2,
      recent: [
        { id: "refine_2", trigger: "second", changes: 0 },
        { id: "refine_1", trigger: "first", changes: 2 },
      ],
    });
    expect(harnessSummary(null)).toBeNull();
  });
});
