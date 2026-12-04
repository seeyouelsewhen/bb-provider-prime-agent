import { describe, expect, it, vi } from "vitest";
import { watchRoster } from "../src/roster-watch.js";

describe("roster watch", () => {
  it("refreshes the watching reads only when the merged roster changed, and stops with the last watcher", async () => {
    vi.useFakeTimers();
    const reads = [{ n: 1 }, { n: 1 }, { n: 2 }, { n: 2 }];
    const invalidate = vi.fn();
    const abort = new AbortController();
    const done = watchRoster(async () => reads.shift(), invalidate, abort.signal, 2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).toHaveBeenCalledTimes(1);
    abort.abort();
    await done;
    vi.useRealTimers();
  });
});
