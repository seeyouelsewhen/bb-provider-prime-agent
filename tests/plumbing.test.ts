import { describe, expect, it } from "vitest";
import { PrimeEventTranslator } from "../src/delta-translation.js";

describe("rlm.end_turn called as a tool", () => {
  it("opens and closes as a muted, suppressed row; other tools keep the default row", () => {
    const translator = new PrimeEventTranslator();
    translator.translate({ type: "run.started", runHandle: "r" });
    const open = translator.translate({
      type: "tool.open",
      runHandle: "r",
      callId: "c1",
      name: "rlm.end_turn",
      args: {},
    });
    expect(open[0]).toMatchObject({ presentation: { suppress: true, icon: { glyph: "Clock" } } });
    const close = translator.translate({
      type: "tool.close",
      runHandle: "r",
      callId: "c1",
      name: "rlm.end_turn",
      result: "Tool rlm.end_turn not found",
      status: "failed",
    });
    expect(close[0]).toMatchObject({ kind: "item.close", status: "failed", presentation: { suppress: true } });
    const other = translator.translate({ type: "tool.open", runHandle: "r", callId: "c2", name: "other", args: {} });
    expect((other[0] as { presentation?: unknown }).presentation).toBeUndefined();
  });
});
