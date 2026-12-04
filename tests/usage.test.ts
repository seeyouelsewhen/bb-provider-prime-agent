import { describe, expect, it } from "vitest";
import { anthropicWindows, codexWindows, primeUsage } from "../src/usage.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

describe("usage windows", () => {
  it("maps the Anthropic OAuth usage response", () => {
    const windows = anthropicWindows({
      five_hour: null,
      seven_day: { utilization: 47.0, resets_at: "2026-12-09T21:00:00.352756+00:00" },
      limits: [
        { kind: "weekly_all", percent: 47, resets_at: "2026-12-09T21:00:00.352756+00:00", scope: null },
        {
          kind: "weekly_scoped",
          percent: 58,
          resets_at: "2026-12-09T21:00:00.352890+00:00",
          scope: { model: { id: null, display_name: "Fable" }, surface: null },
        },
        {
          kind: "five_hour_scoped",
          percent: 90,
          resets_at: "2026-12-09T21:00:00.352890+00:00",
          scope: { model: { id: null, display_name: "Haiku" }, surface: null },
        },
        null,
      ],
    });
    expect(windows).toEqual([
      { kind: "weekly", label: "Weekly limit", usedPercent: 47, resetsAt: "2026-12-09T21:00:00.352Z", model: null },
      { kind: "weekly", label: "Fable", usedPercent: 58, resetsAt: "2026-12-09T21:00:00.352Z", model: "fable" },
    ]);
  });
  it("maps the ChatGPT usage response", () => {
    const windows = codexWindows({
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 6, limit_window_seconds: 604800, reset_at: 1796791893 },
        secondary_window: null,
      },
    });
    expect(windows).toEqual([
      {
        kind: "weekly",
        label: "Weekly limit",
        usedPercent: 6,
        resetsAt: new Date(1796791893000).toISOString(),
        model: null,
      },
    ]);
  });
  it("is unauthenticated without auth.json", async () => {
    expect(await primeUsage(mkdtempSync(`${tmpdir()}/prime-usage-`))).toEqual({ status: "unauthenticated" });
  });
});
