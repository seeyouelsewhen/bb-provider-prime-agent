// Live probes of the rarely exercised daemon paths, each against a throwaway daemon (see the header of tests/fixtures/probe-*.jsonl).
// Scratch daemon: PRIME_AGENT_CODING_AGENT_DIR=<scratch>/agent prime-agent --mode daemon --daemon-socket <scratch>/daemon.sock, where <scratch>/agent/models.json
// defines the providers deadhost (unreachable), deadhaiku (unreachable, same model id as anthropic/claude-haiku-4-5) and badkey (anthropic with a bogus key).
// Run from the repo root with PRIME_AGENT_DAEMON_SOCKET=<scratch>/daemon.sock:
//   ./node_modules/.bin/rolldown scripts/probe-live.ts --platform node --format esm --file /tmp/probe-live.mjs && node /tmp/probe-live.mjs <scenario>
// Scenarios: provider-error, provider-fallback, auth-error, compaction, child-cancel, tool-progress, image-result (the live daemon is fine for this one). Each writes tests/fixtures/probe-<scenario>.jsonl:
// {label, command, response} records for every request and the raw session_event frames in arrival order (minus toolcall_* message_update deltas, which the adapter ignores).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient, type Frame } from "../src/bridge/daemon-client.js";

const scenario = process.argv[2] ?? "";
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
const events: Frame[] = [];
const next = (predicate: (event: Record<string, unknown>) => boolean, timeoutMs = 120_000) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("timed out waiting for an event"));
    }, timeoutMs);
    const off = daemon.onSessionEvent((frame) => {
      if (predicate(frame.event)) {
        clearTimeout(timer);
        off();
        resolve(frame.event);
      }
    });
  });
const idle = async (activeSessionId: string, timeoutMs = 180_000) => {
  const result = await call({ type: "wait_for_idle", activeSessionId, timeoutMs });
  if (result?.timedOut) throw new Error("turn did not finish");
};
const ask = async (activeSessionId: string, message: string) => {
  await call({ type: "prompt", activeSessionId, message, streamingBehavior: "followUp" });
  await idle(activeSessionId);
  return call({ type: "get_last_assistant_text", activeSessionId });
};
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
    events.push(frame as unknown as Frame);
    if (!toolcallDelta(frame)) frames.push(frame);
    console.log("  <-", frame.event.type, JSON.stringify(frame.event).slice(0, 160));
  });
  const dir = mkdtempSync(join(tmpdir(), `prime-probe-${scenario}-`));
  const create = async (config: Record<string, unknown>) => {
    const info = await call({ type: "create", lifecycle: "client_owned", config: { cwd: dir, ...config } });
    const A = info.activeSessionId as string;
    await call({ type: "attach", activeSessionId: A });
    return A;
  };
  switch (scenario) {
    case "provider-error": {
      const A = await create({ provider: "deadhost", model: "dead-model" });
      await ask(A, "Reply with only: OK");
      check(
        events.some((f: any) => f.event.type === "auto_retry_end" && f.event.success === false),
        "auto_retry_end success:false",
      );
      check(
        events.some((f: any) => f.event.type === "message_end" && f.event.message?.stopReason === "error"),
        "assistant message_end stopReason:error",
      );
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    case "provider-fallback": {
      const A = await create({ provider: "deadhaiku", model: "claude-haiku-4-5" });
      const answer = await ask(A, "Reply with only: OK");
      check(
        events.some((f: any) => f.event.type === "auto_retry_start" && f.event.reason === "backup"),
        "auto_retry_start reason:backup",
      );
      check(/OK/.test(JSON.stringify(answer)), `backup provider answered: ${JSON.stringify(answer).slice(0, 120)}`);
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    case "auth-error": {
      const A = await create({ provider: "badkey", model: "claude-haiku-4-5-20251001" });
      await ask(A, "Reply with only: OK");
      check(
        events.some(
          (f: any) => f.event.type === "auto_retry_end" && f.event.success === false && f.event.attempt === 1,
        ),
        "auth failure retries once, then auto_retry_end success:false",
      );
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    case "compaction": {
      // The scratch daemon's settings.json sets compaction.keepRecentTokens low (1500), so a few turns of history already allow a cut.
      const A = await create({});
      for (let i = 0; i < 6; i++) {
        await ask(
          A,
          `Write a ${i % 2 ? "250" : "300"} word passage about topic ${i}: ${["tides", "glass", "owls", "bridges", "ink", "salt"][i]}. Plain prose, no lists, no code.`,
        );
        const end = next((e) => e.type === "compaction_end");
        try {
          await call({ type: "compact", activeSessionId: A });
        } catch {
          continue;
        }
        if ((await end).result) break;
      }
      const end = [...events].reverse().find((f: any) => f.event.type === "compaction_end") as any;
      check(Boolean(end?.event.result), "compaction_end carries result");
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    case "child-cancel": {
      const A = await create({});
      const running = next((e) => e.type === "rlm_child_update" && (e.child as any)?.status === "running");
      await call({
        type: "prompt",
        activeSessionId: A,
        message:
          "Run exactly this Python in one cell and then end your turn with the text 'spawned': h = await rlm.spawn('Count from 1 to 600 one number per second with `await asyncio.sleep(1)` in a loop, printing each. Do not stop early.', name='sleeper')",
      });
      const childId = ((await running).child as any).id as string;
      await idle(A);
      const terminal = next(
        (e) =>
          e.type === "rlm_child_update" && (e.child as any)?.id === childId && (e.child as any).status !== "running",
        30_000,
      );
      const cancelled = await call({ type: "cancel_rlm_child", activeSessionId: A, childId });
      check(cancelled?.cancelled === true, "cancel_rlm_child cancelled:true");
      check(((await terminal).child as any).status === "cancelled", "terminal child status cancelled");
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    case "tool-progress": {
      // Cell output never streams (KernelManagerExecutor drops on_stream); only the kernel bootstrap reports progress, so skip the prewarm (rlmDepth 1) and let the first cell boot it.
      const A = await create({ rlmDepth: 1 });
      await ask(A, "Run exactly this Python in one cell, then reply with only: done\n\nprint(6*7)");
      check(
        events.some((f: any) => f.event.type === "tool_execution_update"),
        "tool_execution_update seen",
      );
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    case "image-result": {
      // Does tool_execution_end.result.content (and the attach snapshot) carry the image an attach_image() cell loads?
      const png = join(dir, "probe.png");
      writeFileSync(
        png,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const A = await create({ rlmDepth: 1 });
      await ask(A, `Run exactly this Python in one cell, then reply with only: done\n\nawait attach_image('${png}')`);
      const end = events.find((f: any) => f.event.type === "tool_execution_end") as any;
      const content = end?.event.result?.content;
      check(
        Array.isArray(content),
        `tool_execution_end.result.content is an array: ${JSON.stringify(end?.event.result).slice(0, 300)}`,
      );
      check(
        Array.isArray(content) && content.some((part: any) => part.type === "image"),
        "tool_execution_end.result.content has an image part",
      );
      await call({ type: "detach", activeSessionId: A });
      const attached = await call({
        type: "attach",
        activeSessionId: A,
        capabilities: ["attach_snapshot", "event_sequence"],
      });
      const toolResults = (attached.snapshot?.messages ?? []).filter((m: any) => m.role === "toolResult");
      check(
        toolResults.some((m: any) => (m.content ?? []).some((part: any) => part.type === "image")),
        `attach snapshot toolResult carries an image part (${toolResults.length} toolResult rows)`,
      );
      await call({ type: "complete_owned_session", activeSessionId: A });
      break;
    }
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
} finally {
  if (scenario)
    writeFileSync(`tests/fixtures/probe-${scenario}.jsonl`, frames.map((f) => JSON.stringify(f)).join("\n") + "\n");
  daemon.close();
}
