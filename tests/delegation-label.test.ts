import { describe, expect, it } from "vitest";
import { briefTitle, childThreadTitle, splitLabel } from "../src/delegation-label.js";

describe("a subagent card's words", () => {
  it("splits the name from the brief at the first colon-space", () => {
    expect(splitLabel("kid-a: Reply pong: now")).toEqual({ name: "kid-a", brief: "Reply pong: now" });
    expect(splitLabel("kid-a")).toEqual({ name: "kid-a", brief: "" });
  });
  it("titles by the first sentence that is not boilerplate, cut to 60 characters", () => {
    expect(briefTitle("You are a scratch child. Reply to the parent with pong. Then stop.")).toBe(
      "Reply to the parent with pong",
    );
    expect(
      briefTitle("Context: x.\nRead the plan first.\nPromptsmith A/B pilot (10 tasks), per the plan in R38."),
    ).toBe("Promptsmith A/B pilot (10 tasks), per the plan in R38");
    const long = briefTitle(`Audit ${"the long thing ".repeat(10)}`);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("\u2026")).toBe(true);
    expect(briefTitle("You are a tester")).toBe("You are a tester");
    expect(briefTitle("")).toBe("");
  });

  it("titles a subagent's thread with its name only", () => {
    expect(childThreadTitle("sleeper: Run ONE python cell, exactly: import bb")).toBe("sleeper");
    expect(childThreadTitle("solo")).toBe("solo");
  });
});
