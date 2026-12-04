// Live proof of the stock checkpoint-fork sequence against the local prime-agent daemon.
// Run from the repo root: ./node_modules/.bin/esbuild scripts/fork-live.ts --bundle --platform=node --format=esm --outfile=/tmp/fork-live.mjs && node /tmp/fork-live.mjs
// Records every request/response frame into tests/fixtures/fork-live.jsonl.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../src/bridge/daemon-client.js";

const daemon = new DaemonClient();
const frames: unknown[] = [];
let step = 0;
async function call(command: Record<string, unknown>): Promise<any> {
  step += 1;
  const label = `${step}:${String(command.type)}`;
  try {
    const data = await daemon.request(command);
    frames.push({ label, command, response: { success: true, data } });
    console.log(label, String(JSON.stringify(data)).slice(0, 300));
    return data;
  } catch (error) {
    frames.push({
      label,
      command,
      response: {
        success: false,
        error: String((error as Error).message),
        errorInfo: (error as { errorInfo?: unknown }).errorInfo,
      },
    });
    console.log(label, "REJECTED", (error as Error).message);
    throw error;
  }
}
const ask = async (activeSessionId: string, message: string) => {
  await call({ type: "prompt", activeSessionId, message });
  const idle = await call({ type: "wait_for_idle", activeSessionId, timeoutMs: 120_000 });
  if (idle?.timedOut) throw new Error("turn did not finish");
  return call({ type: "get_last_assistant_text", activeSessionId });
};
const messages = (activeSessionId: string) =>
  call({ type: "get_session_messages", activeSessionId, start: 0, limit: 100, roles: ["*"] });

const check = (ok: boolean, what: string) => {
  console.log(ok ? "PASS" : "FAIL", what);
  if (!ok) process.exitCode = 1;
};

try {
  await daemon.connect();
  const dir = mkdtempSync(join(tmpdir(), "prime-fork-live-"));
  const source = await call({ type: "create", lifecycle: "client_owned", config: { cwd: dir } });
  const A = source.activeSessionId as string,
    S = source.sessionId as string;
  await ask(A, "Remember this: the secret code word is PELICAN-7. Reply with only: OK");
  await ask(A, "What is 2+2? Reply with the number only.");
  const assistants = await call({
    type: "get_session_messages",
    activeSessionId: A,
    start: 0,
    limit: 10,
    roles: ["assistant"],
  });
  const checkpoint = assistants.messages[0].id as string;
  const last = await call({
    type: "get_session_messages",
    activeSessionId: A,
    start: -1,
    limit: 1,
    roles: ["assistant"],
  });
  check(last.messages[0].id === assistants.messages[1].id, "start:-1 returns the latest assistant entry id");
  const sourceBefore = await messages(A);

  const copy = join(dir, "copy.jsonl");
  await call({ type: "export_jsonl", activeSessionId: A, outputPath: copy });
  const forkWorker = await call({ type: "create", lifecycle: "client_owned", sessionPath: copy, config: { cwd: dir } });
  const A2 = forkWorker.activeSessionId as string;
  check(A2 !== A, "copy gets its own worker");
  console.log("copy sessionId", forkWorker.sessionId, "source", S);
  await call({ type: "fork", activeSessionId: A2, entryId: checkpoint, position: "at" });
  const forkState = await call({ type: "get_state", activeSessionId: A2 });
  const F = forkState.sessionId as string;
  check(F !== S && F !== forkWorker.sessionId, `fork has a new sessionId ${F}`);
  check(forkState.sessionFile !== source.sessionFile, "fork file differs from the source file");
  const forkMessages = await messages(A2);
  check(
    forkMessages.total === 2 && forkMessages.messages.at(-1).id === checkpoint,
    `fork history ends at the checkpoint (total ${forkMessages.total})`,
  );

  const sourceState = await call({ type: "get_state", activeSessionId: A });
  const sourceAfter = await messages(A);
  check(
    sourceState.sessionId === S && sourceState.sessionFile === source.sessionFile && sourceState.activeSessionId === A,
    "source identity untouched",
  );
  check(
    JSON.stringify(sourceAfter) === JSON.stringify(sourceBefore),
    `source messages untouched (total ${sourceAfter.total})`,
  );

  const answer = await ask(A2, "What is the secret code word? Reply with just the word.");
  check(
    /PELICAN-7/i.test(JSON.stringify(answer)),
    `fork answers from pre-fork history: ${JSON.stringify(answer).slice(0, 200)}`,
  );
  const forkAfter = await messages(A2);
  check(forkAfter.total === 4, `fork grew on its own file (total ${forkAfter.total})`);
  check((await messages(A)).total === sourceBefore.total, "source still untouched after the fork's prompt");

  await call({ type: "complete_owned_session", activeSessionId: A2 });
  await call({ type: "complete_owned_session", activeSessionId: A });
} finally {
  writeFileSync("tests/fixtures/fork-live.jsonl", frames.map((f) => JSON.stringify(f)).join("\n") + "\n");
  daemon.close();
}
