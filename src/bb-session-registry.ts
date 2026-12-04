// Which bb thread each Prime session is registered for: the `bb` kernel module finds its bridge socket here.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SKILL_DIR = join(homedir(), ".agents", "skills", "bb");
export const SESSIONS_DIR = join(SKILL_DIR, "sessions");
export interface BbSession {
  socket: string;
  threadId: string;
}

/** Keyed by the durable sessionId: the kernel's RLM_SESSION_ID is the session file stem. */
export function registerBbSession(sessionId: string, entry: BbSession): () => void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  const path = join(SESSIONS_DIR, `${sessionId}.json`);
  const written = JSON.stringify(entry);
  writeFileSync(path, written);
  // A later attach of the same session may have written its own entry by the time this one is let go.
  return () => {
    if (existsSync(path) && readFileSync(path, "utf8") === written) rmSync(path, { force: true });
  };
}
