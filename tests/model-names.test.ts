import { describe, expect, it } from "vitest";
import { modelDescription, modelDisplayNames } from "../src/model-names.js";

describe("model display names (the narrow composer shows only a trailing parenthetical)", () => {
  const models = [
    { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5 (latest)" },
    { provider: "anthropic", id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" },
    { provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5 (200k)" },
    { provider: "opencode-go", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { provider: "openai", id: "gpt-5.5", name: "GPT-5.5" },
  ];
  const list = modelDisplayNames(models);
  const names = {
    get: (id: string, provider = "anthropic") => list[models.findIndex((m) => m.id === id && m.provider === provider)],
  };
  it("drops the (latest) alias marker and keeps the dated sibling distinct, without parentheses", () => {
    expect(names.get("claude-haiku-4-5")).toBe("Claude Haiku 4.5");
    expect(names.get("claude-haiku-4-5-20251001")).toBe("Claude Haiku 4.5 20251001");
  });
  it("leaves every other name alone, other parentheticals included", () => {
    expect(names.get("gpt-5.5", "openai")).toBe("GPT-5.5");
    expect(names.get("claude-haiku-5-5")).toBe("Claude Haiku 5.5 (200k)");
    expect(names.get("claude-haiku-5-5", "opencode-go")).toBe("Claude Haiku 5.5");
  });
});

describe("modelDescription", () => {
  it("lists provider, context window, price per million tokens and image support", () => {
    expect(
      modelDescription({
        provider: "anthropic",
        contextWindow: 1_000_000,
        cost: { input: 10, output: 50 },
        input: ["text", "image"],
      }),
    ).toBe("anthropic · 1M context · $10/$50 per Mtok · images");
    expect(modelDescription({ provider: "x", contextWindow: 200_000, cost: { input: 0, output: 0 } })).toBe(
      "x · 200k context",
    );
    expect(modelDescription({ provider: "x" })).toBe("x");
  });
});
