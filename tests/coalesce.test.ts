import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SliceCoalescer } from "../src/bridge/coalesce.js";

const slice = (kind: string, payload: unknown) =>
  ({ kind: "extension.state", extensionKind: `provider-prime/${kind}`, payload }) as never;

describe("state slices", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("send the first change at once, and a burst after it as one delta of the latest value", () => {
    const sent: { threadId: string; deltas: unknown[] }[] = [];
    const out = new SliceCoalescer((threadId, deltas) => sent.push({ threadId, deltas }), 300);
    out.push("t", slice("queue", { n: 0 }));
    expect(sent).toHaveLength(1);
    for (let n = 1; n <= 20; n++) {
      vi.advanceTimersByTime(10);
      out.push("t", slice("queue", { n }));
    }
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(300);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.deltas).toEqual([slice("queue", { n: 20 })]);
  });

  it("send a value only when it differs from the last one sent, and keep kinds and threads apart", () => {
    const sent: { threadId: string; deltas: unknown[] }[] = [];
    const out = new SliceCoalescer((threadId, deltas) => sent.push({ threadId, deltas }), 300);
    out.push("t", slice("usage", { rows: [] }));
    vi.advanceTimersByTime(1000);
    out.push("t", slice("usage", { rows: [] }));
    out.push("u", slice("usage", { rows: [] }));
    out.push("t", slice("inbox", { pending: [] }));
    expect(sent.map((s) => [s.threadId, s.deltas])).toEqual([
      ["t", [slice("usage", { rows: [] })]],
      ["u", [slice("usage", { rows: [] })]],
      ["t", [slice("inbox", { pending: [] })]],
    ]);
  });

  it("a change that returns to the last sent value before the trailing send is not sent", () => {
    const sent: unknown[] = [];
    const out = new SliceCoalescer((_, deltas) => sent.push(...deltas), 300);
    out.push("t", slice("queue", { n: 0 }));
    out.push("t", slice("queue", { n: 1 }));
    out.push("t", slice("queue", { n: 0 }));
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
  });

  it("flush sends what is waiting now (end of a turn, release)", () => {
    const sent: unknown[] = [];
    const out = new SliceCoalescer((_, deltas) => sent.push(...deltas), 300);
    out.push("t", slice("queue", { n: 0 }));
    out.push("t", slice("queue", { n: 1 }));
    expect(sent).toHaveLength(1);
    out.flush("t");
    expect(sent).toEqual([slice("queue", { n: 0 }), slice("queue", { n: 1 })]);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
  });
});
