import { describe, expect, it } from "vitest";
import { PrimeEventTranslator } from "../src/delta-translation.js";

describe("compaction rows", () => {
  it("open with the Layers icon; a failure reads Compaction failed with its reason", () => {
    const translator = new PrimeEventTranslator();
    translator.translate({ type: "run.started", runHandle: "r" });
    const open = translator.translate({ type: "compaction.started", runHandle: "r", reason: "threshold" });
    expect(open[0]).toMatchObject({ kind: "item.open", presentation: { icon: { glyph: "Layers" } } });
    const closed = translator.translate({
      type: "compaction.ended",
      runHandle: "r",
      aborted: false,
      error: "conversation too long for the summary model (238k > 200k)\nmore",
    });
    expect(closed[0]).toMatchObject({
      kind: "item.close",
      status: "failed",
      presentation: {
        label: { completed: "Compaction failed" },
        title: "\u00b7 conversation too long for the summary model (238k > 200k)",
      },
    });
  });
});
