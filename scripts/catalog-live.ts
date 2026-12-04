// Records the catalog-session reads the bridge makes for model/list and commands/list against the local prime-agent daemon.
// Run from the repo root: ./node_modules/.bin/esbuild scripts/catalog-live.ts --bundle --platform=node --format=esm --outfile=/tmp/catalog-live.mjs && node /tmp/catalog-live.mjs
// Writes tests/fixtures/catalog-live.jsonl: {label, command, response} records in request order.
import { writeFileSync } from "node:fs";
import { DaemonClient } from "../src/bridge/daemon-client.js";

const daemon = new DaemonClient();
const frames: unknown[] = [];
let step = 0;
async function call(command: Record<string, unknown>): Promise<any> {
  step += 1;
  const label = `${step}:${String(command.type)}`;
  const data = await daemon.request(command);
  frames.push({ label, command, response: { success: true, data } });
  console.log(label, String(JSON.stringify(data)).slice(0, 300));
  return data;
}

await daemon.connect();
const catalog = await call({ type: "create", noSession: true, lifecycle: "client_owned", config: { cwd: "/tmp" } });
const activeSessionId = catalog.activeSessionId as string;
await call({ type: "get_available_models", activeSessionId });
await call({ type: "get_state", activeSessionId });
await call({ type: "get_commands", activeSessionId });
await call({ type: "complete_owned_session", activeSessionId });
daemon.close();
writeFileSync("tests/fixtures/catalog-live.jsonl", frames.map((f) => JSON.stringify(f)).join("\n") + "\n");
