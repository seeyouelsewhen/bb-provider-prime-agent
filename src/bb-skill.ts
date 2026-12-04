// The `bb` Python skill prime-agent pre-imports into every kernel (user scope, hidden from the prompt); the bridge
// registers each bb thread's session under sessions/<id>.json so the module can find its socket.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import skillMd from "../skill/SKILL.md" with { type: "text" };
import pyproject from "../skill/pyproject.toml" with { type: "text" };
import { SESSIONS_DIR, SKILL_DIR } from "./bb-session-registry.js";
import moduleInit from "../skill/src/bb/__init__.py" with { type: "text" };

const FILES: Record<string, string> = {
  "SKILL.md": skillMd,
  "pyproject.toml": pyproject,
  "src/bb/__init__.py": moduleInit,
};
const VERSION = createHash("sha256").update(JSON.stringify(FILES)).digest("hex");

export function installBbSkill(): void {
  const stamp = join(SKILL_DIR, ".version");
  try {
    if (readFileSync(stamp, "utf8") === VERSION) return;
  } catch {}
  for (const [name, text] of Object.entries(FILES)) {
    const path = join(SKILL_DIR, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(stamp, VERSION);
}
