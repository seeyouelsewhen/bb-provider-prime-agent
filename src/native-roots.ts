// Where prime-agent itself loads skills and prompt templates from (pa-core skills/loader.rs, prompt_templates.rs, packages/resolve/auto.rs).
// bb lists these as the provider's native skills and commands, and the bridge must not stage the same trees into a session again.
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, normalize, sep } from "node:path";
import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";

/** The default layout under the home and project directories. A moved agent dir and the built-in skills are resolved on the host. */
export const PRIME_NATIVE_ROOTS_DECLARATION: Pick<
  PluginProviderDeclaration,
  "experimental_nativeSkillRoots" | "experimental_nativeCommandRoots" | "experimental_resolvesNativeRoots"
> = {
  experimental_nativeSkillRoots: {
    user: [".prime/agent/skills", ".agents/skills"],
    project: [".prime/agent/skills", { path: ".agents/skills", ancestors: true }],
  },
  experimental_nativeCommandRoots: {
    user: [".prime/agent/prompts"],
    project: [".prime/agent/prompts"],
  },
  experimental_resolvesNativeRoots: true,
};

export interface RootsEnv {
  home: string;
  env: Record<string, string | undefined>;
}

/** `PRIME_AGENT_CODING_AGENT_DIR` moves the whole agent dir (skills, prompts, settings). */
export function agentDir({ home, env }: RootsEnv): string {
  return env.PRIME_AGENT_CODING_AGENT_DIR || join(home, ".prime", "agent");
}

/** The built-in skills ship beside the launcher: `<bin>/../share/prime-agent/skills`. */
export function bundledSkillsDir({ home, env }: RootsEnv): string | undefined {
  const bins = [...(env.PATH ?? "").split(delimiter), join(home, ".local", "bin")];
  for (const bin of bins) {
    if (!bin || !["prime-agent", "prime-agent.cmd", "prime-agent.exe"].some((name) => existsSync(join(bin, name))))
      continue;
    const dir = normalize(join(bin, "..", "share", "prime-agent", "skills"));
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

/** The directories whose skills prime loads for a session in `cwd`, nearest project first. */
export function nativeSkillDirs(where: RootsEnv, cwd: string): string[] {
  const ancestors: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    ancestors.push(join(dir, ".agents", "skills"));
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
  }
  return [
    join(cwd, ".prime", "agent", "skills"),
    ...ancestors,
    join(agentDir(where), "skills"),
    join(where.home, ".agents", "skills"),
    ...[bundledSkillsDir(where)].filter((d): d is string => d !== undefined),
  ];
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Whether `path` is one of the directories (or inside one) that prime already reads. */
export function isNativeSkillPath(path: string, dirs: string[]): boolean {
  const target = real(path);
  return dirs.some((dir) => {
    const root = real(dir);
    return target === root || target.startsWith(root + sep);
  });
}

/** What the host adds to the declaration: a moved agent dir, and the built-in skills. */
export function resolvePrimeNativeRoots(where: RootsEnv): {
  skills: { path: string; origin: "user" }[];
  commands: { path: string; origin: "user" }[];
} {
  const defaults = join(where.home, ".prime", "agent");
  const moved = agentDir(where);
  const bundled = bundledSkillsDir(where);
  return {
    skills: [
      ...(moved !== defaults ? [{ path: join(moved, "skills"), origin: "user" as const }] : []),
      ...(bundled ? [{ path: bundled, origin: "user" as const }] : []),
    ],
    commands: moved !== defaults ? [{ path: join(moved, "prompts"), origin: "user" as const }] : [],
  };
}
