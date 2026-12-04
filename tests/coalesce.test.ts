import { describe, expect, it } from "vitest";
import { SliceChanges } from "../src/bridge/coalesce.js";

const slice = (kind: string, payload: unknown) =>
  ({ kind: "extension.state", extensionKind: `provider-prime/${kind}`, payload }) as never;

describe("state slices", () => {
  it("are sent only when the value differs from the last one sent, kinds and threads apart; a released thread starts again", () => {
    const out = new SliceChanges();
    expect(out.changed("t", slice("quota", { parked: false }))).toBe(true);
    expect(out.changed("t", slice("quota", { parked: false }))).toBe(false);
    expect(out.changed("u", slice("quota", { parked: false }))).toBe(true);
    expect(out.changed("t", slice("other", { parked: false }))).toBe(true);
    expect(out.changed("t", slice("quota", { parked: true }))).toBe(true);
    out.forget("t");
    expect(out.changed("t", slice("quota", { parked: true }))).toBe(true);
    expect(out.changed("u", slice("quota", { parked: false }))).toBe(false);
  });
});
