import { describe, expect, it } from "vitest";
import { skillOf, skillResultText, skillRowOf, type SkillCallEvent } from "../src/skill-calls.js";
import type { SkillInfo } from "../src/skill-meta.js";

const start = (args: Record<string, string>, over: Partial<SkillCallEvent> = {}): SkillCallEvent => ({
  id: "1:1",
  phase: "start",
  skill: "fixture_search",
  fn: "search",
  args,
  ...over,
});
const declared = (over: Partial<SkillInfo>): SkillInfo => ({ name: "fixture-search", ...over });

describe("a reported skill call", () => {
  it("is the native row its skill declares, with the argument it names or else the first one", () => {
    const search = declared({ row: "web-search", queryArg: "query" });
    expect(skillRowOf(search, start({ limit: "3", query: "Astro release" })).item).toEqual({
      type: "webSearch",
      queries: ["Astro release"],
    });
    expect(skillRowOf(declared({ row: "web-search" }), start({ q: "first" })).item).toEqual({
      type: "webSearch",
      queries: ["first"],
    });
    expect(skillRowOf(search, start({ query: "x" })).presentation.label.completed).toBe("Searched the web");
    expect(skillRowOf(declared({ row: "web-fetch", urlArg: "url" }), start({ url: "https://a.dev/x" })).item).toEqual({
      type: "webFetch",
      url: "https://a.dev/x",
      pattern: null,
    });
    expect(skillRowOf(declared({ row: "file-read", pathArg: "path" }), start({ path: "/tmp/a.txt" })).item).toEqual({
      type: "fileRead",
      path: "/tmp/a.txt",
    });
    expect(skillRowOf(declared({ row: "image-view" }), start({ p: "/tmp/a.png" })).item).toEqual({
      type: "imageView",
      path: "/tmp/a.png",
    });
  });

  it("is the generic skill row (skill name, first argument) when no row kind is declared or its argument is missing", () => {
    for (const skill of [declared({}), declared({ row: "web-search" }), undefined]) {
      const row = skillRowOf(skill, start(skill?.row ? {} : { query: "Astro release" }));
      expect(row.item).toMatchObject({ type: "tool", tool: "fixture_search.search" });
      expect(row.presentation.label.completed).toBe("Fixture Search");
      expect(row.presentation.icon.glyph).toBe("Wrench");
    }
    expect(skillRowOf(declared({}), start({ query: "Astro release" })).presentation.title).toBe("\u00b7 Astro release");
  });

  it("finds its skill by module name and shows a dict result as indented JSON, an error as it is", () => {
    const skills = [declared({}), { name: "other-skill" }];
    expect(skillOf(skills, "fixture_search")).toBe(skills[0]);
    expect(skillOf(skills, "nothing")).toBeUndefined();
    expect(skillResultText({ ...start({}), phase: "end", result: "{'a': 1}" })).toBe('{\n  "a": 1\n}');
    expect(skillResultText({ ...start({}), phase: "end", error: "ValueError: bad" })).toBe("ValueError: bad");
  });
});
