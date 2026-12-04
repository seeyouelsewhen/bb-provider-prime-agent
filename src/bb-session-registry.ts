// Which bb thread each Prime session is registered for: the `bb` kernel module finds its bridge socket here.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(path, JSON.stringify(entry));
  return () => rmSync(path, { force: true });
}
