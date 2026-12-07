import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isNativeSkillPath, nativeSkillDirs, resolvePrimeNativeRoots } from "../src/native-roots.js";

const tmp = () => mkdtempSync(join(tmpdir(), "prime-roots-"));

describe("prime's native skill and command roots", () => {
  it("adds nothing for the default agent dir and no launcher, and the moved agent dir plus the built-in skills otherwise", () => {
    const home = tmp();
    expect(resolvePrimeNativeRoots({ home, env: { PATH: "" } })).toEqual({ skills: [], commands: [] });

    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "prime-agent"), "#!/bin/sh");
    mkdirSync(join(home, "share", "prime-agent", "skills"), { recursive: true });
    expect(resolvePrimeNativeRoots({ home, env: { PATH: bin, PRIME_AGENT_CODING_AGENT_DIR: "/data/agent" } })).toEqual({
      skills: [
        { path: "/data/agent/skills", origin: "user" },
        { path: join(home, "share", "prime-agent", "skills"), origin: "user" },
      ],
      commands: [{ path: "/data/agent/prompts", origin: "user" }],
    });
  });

  it.each(["prime-agent.cmd", "prime-agent.exe"])("finds bundled skills beside %s", (launcher) => {
    const home = tmp();
    const bin = join(home, "bin");
    const skills = join(home, "share", "prime-agent", "skills");
    mkdirSync(bin);
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(bin, launcher), "");
    expect(resolvePrimeNativeRoots({ home, env: { PATH: bin } }).skills).toEqual([{ path: skills, origin: "user" }]);
  });

  it("lists the project, ancestor (up to the git root), user and home skill dirs", () => {
    const home = tmp();
    const repo = join(tmp(), "repo");
    const cwd = join(repo, "pkg");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(cwd);
    expect(nativeSkillDirs({ home, env: { PATH: "" } }, cwd)).toEqual([
      join(cwd, ".prime", "agent", "skills"),
      join(cwd, ".agents", "skills"),
      join(repo, ".agents", "skills"),
      join(home, ".prime", "agent", "skills"),
      join(home, ".agents", "skills"),
    ]);
  });

  it("knows a root prime loads, also through a symlink and for a tree inside one, and not another", () => {
    const base = tmp();
    const native = join(base, "native");
    mkdirSync(join(native, "tree"), { recursive: true });
    mkdirSync(join(base, "other"));
    symlinkSync(native, join(base, "link"));
    expect(isNativeSkillPath(native, [native])).toBe(true);
    expect(isNativeSkillPath(join(base, "link"), [native])).toBe(true);
    expect(isNativeSkillPath(join(native, "tree"), [native])).toBe(true);
    expect(isNativeSkillPath(join(base, "other"), [native])).toBe(false);
    expect(isNativeSkillPath(native + "-more", [native])).toBe(false);
  });
});
