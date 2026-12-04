import { describe, expect, it } from "vitest";
import { forkWorkerToUnload, isHiddenFork } from "../src/hidden-fork.js";

const thread = (over: object = {}) => ({
  providerId: "prime",
  originKind: "fork",
  visibility: "hidden",
  lifecycleOwnerThreadId: "thr_owner",
  ...over,
});

describe("the forks that are not sessions of their own", () => {
  it("are Prime forks that are hidden or owned by the thread they came from, whichever plugin made them", () => {
    expect(isHiddenFork(thread())).toBe(true);
    expect(isHiddenFork(thread({ lifecycleOwnerThreadId: null }))).toBe(true);
    expect(isHiddenFork(thread({ visibility: "visible" }))).toBe(true);
  });

  it("are not a visible fork the user made, a subagent's thread, another provider's thread or a plain thread", () => {
    expect(isHiddenFork(thread({ visibility: "visible", lifecycleOwnerThreadId: null }))).toBe(false);
    expect(isHiddenFork(thread({ originKind: null }))).toBe(false);
    expect(isHiddenFork(thread({ providerId: "codex" }))).toBe(false);
  });
});

/** What bb's thread.archived event carries for a hidden fork made by `bb thread fork --visibility hidden --lifecycle-owner-thread` (logged from a live run). */
const archivedEventThread = {
  id: "thr_crmfjr4ck7",
  projectId: "proj_4qu7h8y6tq",
  environmentId: "env_h5waep92hi",
  providerId: "prime",
  title: "Side chat four",
  sectionId: null,
  status: "idle",
  parentThreadId: null,
  sourceThreadId: "thr_nqhmxt6ru9",
  lifecycleOwnerThreadId: "thr_nqhmxt6ru9",
  originKind: "fork",
  originPluginId: null,
  visibility: "hidden",
  archivedAt: 1796363900000,
};

describe("the worker to unload when a thread is archived or deleted", () => {
  it("is read from the live event's thread, which has the fields the rule needs", () => {
    expect(isHiddenFork(archivedEventThread)).toBe(true);
  });

  it("is the worker of an indexed hidden fork, found by the thread id alone; nothing for any other thread", () => {
    const sessions = { sessionOf: (id: string) => ({ thr_fork: "s-fork", thr_plain: "s-plain" })[id] ?? null };
    const hidden = new Map([["s-fork", "host_1"]]);
    expect(forkWorkerToUnload("thr_fork", sessions, hidden)).toEqual({ sessionId: "s-fork", hostId: "host_1" });
    expect(forkWorkerToUnload("thr_plain", sessions, hidden)).toBeNull();
    expect(forkWorkerToUnload("thr_unknown", sessions, hidden)).toBeNull();
  });
});
