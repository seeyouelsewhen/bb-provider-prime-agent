// Live probe: a parent-origin send_message into a RUNNING subagent while the parent sits inside rlm.collect (a plain `prompt` into a running child would change what the parent collects).
// Recorded verdict (2026-12-03): the parent's collect waits for the child's message turn and captures its reply as the answer, so the bridge keeps refusing turns while the record is running.
// Run from the repo root: ./node_modules/.bin/rolldown scripts/child-send-live.ts --format esm --platform node --file /tmp/child-send-live.mjs && node /tmp/child-send-live.mjs
// Records every request/response and the session_event frames of both sessions (minus toolcall_* deltas) into tests/fixtures/child-send-while-running.jsonl.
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
const next = (
  predicate: (frame: { activeSessionId: string; event: Record<string, unknown> }) => boolean,
  timeoutMs = 120_000,
) =>
  new Promise<{ activeSessionId: string; event: Record<string, unknown> }>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("timed out waiting for an event"));
    }, timeoutMs);
    const off = daemon.onSessionEvent((frame) => {
      if (predicate(frame)) {
        clearTimeout(timer);
        off();
        resolve(frame);
      }
    });
  });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (ok: boolean, what: string) => {
  console.log(ok ? "PASS" : "FAIL", what);
  if (!ok) process.exitCode = 1;
};

try {
  await daemon.connect();
  const toolcallDelta = (frame: { event: Record<string, unknown> }) =>
    frame.event.type === "message_update" &&
    String((frame.event.assistantMessageEvent as { type?: string } | undefined)?.type ?? "").startsWith("toolcall_");
  daemon.onSessionEvent((frame) => {
    if (!toolcallDelta(frame)) frames.push({ ...frame, at: Date.now() });
    console.log("  <-", frame.activeSessionId.slice(0, 6), frame.event.type, JSON.stringify(frame.event).slice(0, 140));
  });
  const dir = mkdtempSync(join(tmpdir(), "prime-child-send-"));
  const parent = await call({ type: "create", lifecycle: "client_owned", config: { cwd: dir } });
  const A = parent.activeSessionId as string;
  await call({ type: "attach", activeSessionId: A });
  const running = next(
    (f) =>
      f.activeSessionId === A && f.event.type === "rlm_child_update" && (f.event.child as any)?.status === "running",
  );
  const parentDone = next((f) => f.activeSessionId === A && f.event.type === "agent_end", 170_000);
  await call({
    type: "prompt",
    activeSessionId: A,
    message:
      "Run exactly this Python in one cell, then reply with only the printed line (nothing else, do not read your inbox):\n\nh = await rlm.spawn('Run `await asyncio.sleep(15)` in one Python cell, then end your turn with exactly the text TASK-DONE and nothing else.', name='waiter'); r = await rlm.collect(timeout_ms=50000); print(repr(r))",
  });
  const child = (await running).event.child as any;
  const childId = child.id as string;
  await call({ type: "attach", activeSessionId: child.activeSessionId });
  const C = (await next((f) => f.activeSessionId === child.activeSessionId && f.event.type === "agent_start", 60_000))
    .activeSessionId;
  await sleep(3000);
  const taskEnd = next((f) => f.activeSessionId === C && f.event.type === "agent_end", 120_000);
  await call({
    type: "send_message",
    targetActiveSessionId: C,
    fromActiveSessionId: A,
    agentOrigin: true,
    message: "When you read this, reply with exactly: PROBE-ACK",
    deliveryMode: "follow_up",
  });
  const childState = await call({ type: "get_state", activeSessionId: C });
  check(childState.isStreaming === true, "child still streaming its task after send_message");
  await taskEnd;
  const sentinel = await Promise.race([
    parentDone.then(() => "parent" as const),
    next((f) => f.activeSessionId === C && f.event.type === "agent_start", 120_000).then(() => "child-turn" as const),
  ]);
  console.log("after the task turn ended, first:", sentinel);
  await parentDone;
  const parentIdle = await call({ type: "wait_for_idle", activeSessionId: A, timeoutMs: 60_000 });
  check(parentIdle?.timedOut !== true, "parent turn finished");
  const parentText = await call({ type: "get_last_assistant_text", activeSessionId: A });
  const record = (await call({ type: "get_rlm_children", activeSessionId: A })).children.find(
    (k: any) => k.id === childId,
  );
  await call({ type: "wait_for_idle", activeSessionId: C, timeoutMs: 120_000 });
  const childText = await call({ type: "get_last_assistant_text", activeSessionId: C });
  check(
    sentinel === "child-turn",
    "the parent's collect waited for the child's message turn (the same holds for send_message as for a prompt)",
  );
  check(
    /PROBE-ACK/.test(JSON.stringify(childText)),
    `child answered the message: ${JSON.stringify(childText).slice(0, 200)}`,
  );
  check(
    record?.status === "done" &&
      !/TASK-DONE/.test(record?.answerPreview ?? "") &&
      /PROBE-ACK/.test(record?.answerPreview ?? ""),
    `parent record captured the message reply, not the task answer: ${JSON.stringify(record?.answerPreview)}`,
  );
  check(
    /PROBE-ACK/.test(JSON.stringify(parentText)) && !/TASK-DONE/.test(JSON.stringify(parentText)),
    "collect result carries the message reply",
  );
  await call({ type: "complete_owned_session", activeSessionId: A });
} finally {
  writeFileSync(
    "tests/fixtures/child-send-while-running.jsonl",
    frames.map((f) => JSON.stringify(f)).join("\n") + "\n",
  );
  daemon.close();
}
