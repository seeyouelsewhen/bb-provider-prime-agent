import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { holdsPythonSkill } from "../src/bridge/skill-roots.js";

const base = mkdtempSync(join(tmpdir(), "prime-skill-roots-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("bb skill roots read in place", () => {
  it("a root of markdown skills is passed; a root with a Python skill is not", () => {
    const markdown = join(base, "markdown");
    mkdirSync(join(markdown, "browser-automation"), { recursive: true });
    writeFileSync(join(markdown, "browser-automation", "SKILL.md"), "# b\n");
    const python = join(base, "python");
    mkdirSync(join(python, "kernel-skill", "src"), { recursive: true });
    writeFileSync(join(python, "kernel-skill", "SKILL.md"), "# k\n");
    writeFileSync(join(python, "kernel-skill", "pyproject.toml"), "[project]\n");
    expect(holdsPythonSkill(markdown)).toBe(false);
    expect(holdsPythonSkill(python)).toBe(true);
    expect(holdsPythonSkill(join(base, "missing"))).toBe(false);
  });
});
