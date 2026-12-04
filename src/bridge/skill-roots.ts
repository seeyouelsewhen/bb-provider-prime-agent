import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A skill directory with a `pyproject.toml` (and `src/<name>/__init__.py`) is a Python skill: prime imports it as a module in the
 * kernel (pa-core skills/discovery.rs `detect_python_skill`), and skills passed per session load at Temporary scope, which is imported
 * (skills/mod.rs `get_python_skill_runtime_info` skips only Project scope). bb's skill roots are read in place; a root holding such a
 * skill is left out, so a bb skill never becomes a module in every bb kernel.
 */
export function holdsPythonSkill(root: string): boolean {
  try {
    if (statSync(join(root, "pyproject.toml"), { throwIfNoEntry: false })?.isFile()) return true;
    return readdirSync(root).some((name) =>
      statSync(join(root, name, "pyproject.toml"), { throwIfNoEntry: false })?.isFile(),
    );
  } catch {
    return false;
  }
}
