import { describe, expect, it, vi } from "vitest";
import { SessionThreads } from "../src/session-threads.js";

describe("one bb thread per Prime session", () => {
  it("opens the thread that already exists and never spawns another", async () => {
    const threads = new SessionThreads();
    threads.set("s", "thr_1");
    const spawn = vi.fn(async () => "thr_new");
    expect(await threads.open("s", async () => true, spawn)).toEqual({ threadId: "thr_1", created: false });
    expect(spawn).not.toHaveBeenCalled();
  });
  it("unarchives the existing thread (the exists check does it) and still opens it", async () => {
    const threads = new SessionThreads();
    threads.set("s", "thr_1");
    const unarchive = vi.fn();
    const result = await threads.open(
      "s",
      async () => (unarchive(), true),
      async () => "thr_new",
    );
    expect(unarchive).toHaveBeenCalledTimes(1);
    expect(result.threadId).toBe("thr_1");
  });
  it("spawns one thread when none exists, remembers it, and a second click opens the same one", async () => {
    const threads = new SessionThreads();
    const spawn = vi.fn(async () => "thr_1");
    expect(await threads.open("s", async () => true, spawn)).toEqual({ threadId: "thr_1", created: true });
    expect(await threads.open("s", async () => true, spawn)).toEqual({ threadId: "thr_1", created: false });
    expect(spawn).toHaveBeenCalledTimes(1);
  });
  it("shares one spawn between clicks that overlap", async () => {
    const threads = new SessionThreads();
    let finish!: (id: string) => void;
    const spawn = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const first = threads.open("s", async () => true, spawn);
    const second = threads.open("s", async () => true, spawn);
    finish("thr_1");
    expect(await first).toEqual(await second);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
  it("spawns again when the known thread is gone", async () => {
    const threads = new SessionThreads();
    threads.set("s", "thr_gone");
    expect(
      await threads.open(
        "s",
        async () => false,
        async () => "thr_2",
      ),
    ).toEqual({ threadId: "thr_2", created: true });
    expect(threads.get("s")).toBe("thr_2");
  });
  it("lets a failed open be tried again", async () => {
    const threads = new SessionThreads();
    await expect(
      threads.open(
        "s",
        async () => true,
        async () => Promise.reject(new Error("no project")),
      ),
    ).rejects.toThrow("no project");
    expect(
      await threads.open(
        "s",
        async () => true,
        async () => "thr_1",
      ),
    ).toEqual({ threadId: "thr_1", created: true });
  });

  it("finds the session a thread runs, until the thread is forgotten", () => {
    const threads = new SessionThreads();
    threads.set("s", "thr_1");
    expect(threads.sessionOf("thr_1")).toBe("s");
    expect(threads.sessionOf("thr_other")).toBeNull();
    threads.forget("thr_1");
    expect(threads.sessionOf("thr_1")).toBeNull();
  });
});
