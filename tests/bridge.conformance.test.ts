import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { DaemonClient } from "../src/bridge/daemon-client.js";
import { experimental_createBridgeDeltaEventCollector as deltaCollector } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { ClaimStore } from "../src/bridge/session-state.js";
import { createPrimeLogic } from "../src/bridge/bridge.js";
import { BridgeShim } from "../src/bridge/shim.js";
import { LOGIC_CONTRACT, type LogicFactory } from "../src/bridge/logic-contract.js";

/** What the kernel's `bb` module does: one request on the session's socket. */
const kernel = (id: string, method: string, params: object = {}): Promise<{ result?: unknown; error?: string }> =>
  new Promise((resolve, reject) => {
    const entry = registry.get(id);
    if (!entry) return reject(new Error("no registry entry"));
    const socket = createConnection(entry.socket);
    let data = "";
    socket.on("data", (chunk) => (data += chunk));
    socket.on("end", () => resolve(JSON.parse(data)));
    socket.on("error", reject);
    socket.write(JSON.stringify({ method, params }) + "\n");
  });

const registry = vi.hoisted(() => new Map<string, { socket: string; threadId: string }>());
const registration = vi.hoisted(() => ({ fail: false }));
vi.mock("../src/bb-session-registry.js", () => ({
  registerBbSession: (id: string, entry: { socket: string; threadId: string }) => {
    if (registration.fail) throw new Error("registry unavailable");
    registry.set(id, entry);
    return () => registry.delete(id);
  },
}));
vi.mock("../src/prime-settings.js", () => ({
  readPrimeSettings: async () => ({ autoCompaction: true, compactionThresholdPercent: 95 }),
}));

const SESSION = "01a2-conformance-session";
const FORKED = "01a2-forked-session";
const HELLO = {
  type: "daemon_hello",
  protocol: { name: "prime-agent.daemon", version: 7 },
  clientId: "daemon-client:test",
  appVersion: "0.10.7",
  schemaRevision: 31,
};
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
const catalog = fixture("catalog-live.jsonl");
const recorded = (command: string) => catalog.find((f) => f.command.type === command)!.response.data;
/** The first prompted run of daemon-runs.jsonl (agent_start .. agent_end), re-keyed to the fake's active session. */
const firstRun = (activeSessionId: string) => {
  const frames = fixture("daemon-runs.jsonl").filter((f) => f.type === "session_event");
  return frames
    .slice(0, frames.findIndex((f) => f.event.type === "agent_end") + 1)
    .map((f) => ({ ...f, activeSessionId }));
};
const frame = (activeSessionId: string, sequence: number, event: Record<string, unknown>) => ({
  type: "session_event",
  activeSessionId,
  event,
  meta: { sequence, cursor: { generation: "gen", sequence } },
});

interface Command {
  id: string;
  command: { type: string; [key: string]: unknown };
}
interface Fake {
  path: string;
  dir: string;
  sessionFile: string;
  commands: Command[];
  workers: number;
  rejectCreate: boolean;
  rejectCatalog: boolean;
  /** set_model answers "Model not found": a thread/start with a model the daemon cannot use. */
  rejectModel: boolean;
  /** attach answers a session whose run is still going (bb restarted mid-turn). */
  streaming: boolean;
  /** Command types the daemon never answers (a supervisor that died with its socket still open). */
  mute: Set<string>;
  /** Prime sends no session_action_update after an agent_end unless its queue changed: the default here follows it with one. */
  noActionUpdate: boolean;
  /** Command types this daemon does not know: it answers "Unknown daemon command: <type>". */
  missing: Set<string>;
  /** What `list` answers: the live sessions. */
  listed: Record<string, unknown>[];
  /** get_available_models answers an empty catalog: what a daemon with no signed-in provider looks like. */
  noModels: boolean;
  /** Extra `get_commands` rows (skills with a source path). */
  skillRows?: Record<string, unknown>[];
  /** Transcript messages the attach snapshot carries. */
  history?: unknown[];
  /** The subagents `get_rlm_children` lists, and the roster rows the daemon pushes. */
  children: Record<string, unknown>[];
  roster: Record<string, unknown>[];
  /** The directory a created or reopened worker reports. */
  cwd?: string;
  /** The session identity the next `create` answers with. */
  nextCreate?: { sessionId: string; sessionFile: string };
  /** What `get_session_stats` answers: the session's lifetime totals. */
  stats?: Record<string, unknown>;
  /** list_kernel_bash and heartbeats_list answers. */
  shells: unknown[];
  shellReads: number;
  heartbeats: unknown[];
  /** cron_list answers: heartbeats and schedules of the session. */
  crons: unknown[];
  /** get_connection_state reports a compaction in progress. */
  compacting?: boolean;
  /** create{sessionPath} is refused as held by this live worker, as when the TUI has the session open. */
  heldBy?: string;
  /** Workers whose session was replaced by `fork`; their get_state answers the forked session. */
  forked: Set<string>;
  push(frame: unknown): void;
  close(): void;
}

/** Answers the daemon commands the bridge sends; each create{sessionPath} is a new worker (act-1, act-2, ...). */
/** The activity feed's own reads run beside every session; the tests list the commands a request caused. */
const FEED_COMMANDS = new Set(["roster_subscribe", "list_kernel_bash", "heartbeats_list", "cron_list"]);

function fakeDaemon(hello: Record<string, unknown> = HELLO): Promise<Fake> {
  const dir = mkdtempSync(join(tmpdir(), "prime-conformance-"));
  const sessionFile = join(dir, `${SESSION}.jsonl`);
  writeFileSync(sessionFile, "");
  const server: Server = createServer();
  const sockets: Socket[] = [];
  const fake: Fake = {
    path: join(dir, "daemon.sock"),
    dir,
    sessionFile,
    commands: [],
    workers: 0,
    rejectCreate: false,
    rejectCatalog: false,
    rejectModel: false,
    streaming: false,
    mute: new Set(),
    noActionUpdate: false,
    missing: new Set(),
    listed: [],
    children: [],
    roster: [],
    noModels: false,
    forked: new Set(),
    shells: [],
    shellReads: 0,
    heartbeats: [],
    crons: [],
    push: (frame) => {
      for (const s of sockets) if (s.writable && !s.destroyed) s.write(JSON.stringify(frame) + "\n");
      // Prime follows every agent_end with a session_action_update saying nothing is queued or active, unless a continuation starts first.
      const f = frame as {
        type?: string;
        activeSessionId?: string;
        event?: { type?: string };
        meta?: { sequence?: number; cursor?: unknown };
      };
      if (!fake.noActionUpdate && f.type === "session_event" && f.event?.type === "agent_end")
        setTimeout(() => {
          for (const s of sockets)
            if (s.writable && !s.destroyed)
              s.write(
                JSON.stringify({
                  ...f,
                  event: { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } },
                }) + "\n",
              );
        }, 0);
    },
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  const answer = ({ type, ...command }: Command["command"]): unknown => {
    if (fake.missing.has(type)) throw new Error(`Unknown daemon command: ${type}`);
    switch (type) {
      case "create":
        if (command.noSession)
          return { activeSessionId: "catalog", sessionId: "catalog-session", model: recorded("get_state").model };
        if (fake.rejectCreate) throw new Error(`Session file not found: ${String(command.sessionPath)}`);
        if (fake.heldBy && command.sessionPath)
          throw Object.assign(new Error("Session is already active"), {
            errorInfo: {
              code: "session_already_active",
              sessionPath: command.sessionPath,
              activeSessionId: fake.heldBy,
            },
          });
        return {
          activeSessionId: `act-${++fake.workers}`,
          ...(fake.cwd ? { cwd: fake.cwd } : {}),
          ...(fake.nextCreate ?? { sessionId: SESSION, sessionFile }),
        };
      case "attach":
        return {
          activeSessionId: command.activeSessionId,
          snapshot: {
            state: {
              isStreaming: fake.streaming,
              model: { provider: "anthropic", id: "claude-fable-5-1" },
              thinkingLevel: "medium",
              serviceTier: "default",
              contextUsage: { tokens: 1200, contextWindow: 200000 },
            },
            lastEventSequence: 0,
            ...(fake.history ? { messages: fake.history } : {}),
          },
        };
      case "get_rlm_children":
        return { children: fake.children };
      case "roster_subscribe":
        return { roster: fake.roster };
      case "list_kernel_bash":
        fake.shellReads++;
        return { activities: fake.shells };
      case "heartbeats_list":
        return { heartbeats: fake.heartbeats };
      case "cron_list":
        return { jobs: fake.crons };
      case "get_connection_state":
        return { isCompacting: fake.compacting ?? false };
      case "list":
        return { sessions: fake.listed };
      case "get_commands":
        return { commands: [...recorded("get_commands").commands.slice(0, 2), ...(fake.skillRows ?? [])] };
      case "get_model_catalog":
        if (fake.rejectCatalog) throw new Error("catalog refresh unavailable");
        return { models: [], configuredProviders: [] };
      case "get_available_models":
        return fake.noModels ? { models: [] } : recorded("get_available_models");
      case "get_state":
        if (command.activeSessionId === fake.heldBy)
          return { activeSessionId: fake.heldBy, sessionId: SESSION, sessionFile };
        if (fake.forked.has(String(command.activeSessionId)))
          return {
            activeSessionId: command.activeSessionId,
            sessionId: FORKED,
            sessionFile: join(dir, `${FORKED}.jsonl`),
          };
        return recorded("get_state");
      case "get_session_stats":
        return fake.stats ?? { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
      case "get_session_messages":
        return {
          messages: [{ id: `last-${String(command.activeSessionId)}-${String((command.roles as string[])[0])}` }],
        };
      case "export_jsonl":
        writeFileSync(String(command.outputPath), "");
        return { path: command.outputPath };
      case "fork":
        fake.forked.add(String(command.activeSessionId));
        return { cancelled: false };
      case "prompt":
      case "steer":
      case "abort":
      case "abort_compaction":
      case "wait_for_idle":
      case "detach":
      case "set_model":
        if (fake.rejectModel) throw new Error("Model not found: fake/fake-1");
      case "set_thinking_level":
      case "set_service_tier":
      case "execute_bash":
      case "compact":
        return null;
      default:
        throw new Error(`unexpected command ${type}`);
    }
  };
  server.on("connection", (s) => {
    sockets.push(s);
    s.setEncoding("utf8");
    // A client that went away mid-test (a replaced bridge) is not an error of the fake.
    s.on("error", () => {});
    fake.push(hello);
    let buffer = "";
    s.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const envelope = JSON.parse(buffer.slice(0, newline)) as Command;
        buffer = buffer.slice(newline + 1);
        if (!FEED_COMMANDS.has(envelope.command.type)) fake.commands.push(envelope);
        if (fake.mute.has(envelope.command.type)) continue;
        try {
          fake.push({
            id: envelope.id,
            type: "response",
            command: envelope.command.type,
            success: true,
            data: answer(envelope.command),
          });
        } catch (error) {
          fake.push({
            id: envelope.id,
            type: "response",
            command: envelope.command.type,
            success: false,
            error: (error as Error).message,
            errorInfo: (error as { errorInfo?: unknown }).errorInfo,
          });
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(fake.path, () => resolve(fake)));
}

const SLICES = /^provider-prime\/(link|heartbeats|schedules|usage|harness)$/;
type Outbound = { id?: string | number; method?: string; params?: any; result?: any; error?: any };
/** The bridge entry driven through handleLine; outbound lines are collected in order. */
function bridgeUnderTest(daemon: DaemonClient, dataDir: string, handover = false) {
  const asked: string[] = [];
  const control = { refuse: "", live: true, deleted: false, failFirst: false, collapseWhitespace: false, hold: false };
  /** Turns bb has queued (its concurrency limit) and not yet released to the bridge. */
  const held: (() => void)[] = [];
  const outbound: Outbound[] = [];
  const waiters = new Set<() => void>();
  /** The state slices the bridge pushes about the daemon side of the session; they are tested apart from the transcript. */
  const slices: ThreadDelta[] = [];
  /** bb's host rejects a whole thread/delta batch that does not satisfy the protocol schema; every batch the bridge sends is checked the same way. */
  const invalid: string[] = [];
  const collector = deltaCollector("prime");
  /** What bb does with a prompt shown as the user's own message: it sends the prompt back as a turn. */
  const tells: [string, string, string][] = [];
  const tell = async (threadId: string, text: string, mode: string) => {
    tells.push([threadId, text, mode]);
    if (control.refuse) throw new Error(control.refuse);
    if (control.failFirst && tells.length === 1) throw new Error("bb refused the message");
    const release = () =>
      send(
        "turn/start",
        turn(
          threadId,
          `creq_${"abcdefghijkmnpqrstuvwxyz"[tells.length % 24]}${"abcdefghijkmnpqrstuvwxyz"[Math.floor(tells.length / 24)]}aaaaaaaa`,
          control.collapseWhitespace ? text.replace(/\s+/g, " ") : text,
        ),
      );
    if (control.hold) {
      held.push(release);
      return "Thread message queued (concurrency-limit); it dispatches when that clears";
    }
    setTimeout(release, 0);
  };
  const logic = createPrimeLogic(
    daemon,
    (line) => {
      const message: Outbound = JSON.parse(line);
      try {
        collector.assembleMessage(message as never);
      } catch (error) {
        invalid.push(String(error));
      }
      const pushed = (message.params?.deltas ?? []) as ThreadDelta[];
      if (
        message.method === "thread/delta" &&
        pushed.every((d) => d.kind === "extension.state" && SLICES.test(d.extensionKind))
      )
        slices.push(...pushed);
      else outbound.push(message);
      for (const wake of waiters) wake();
    },
    tell,
    async () => (control.deleted ? "deleted" : control.live ? "live" : "gone"),
    async (args) => void asked.push(args.join(" ")),
  );
  logic.start({ pluginId: "provider-prime", dataDir, tempDir: dataDir, ...(handover ? { handover } : {}) });
  let id = 0;
  const until = (predicate: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (predicate()) {
          waiters.delete(check);
          resolve();
        }
      };
      waiters.add(check);
      check();
    });
  const send = (method: string, params: unknown) => {
    const requestId = `r${++id}`;
    logic.handleLine(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }));
    return requestId;
  };
  const response = async (requestId: string) => {
    await until(() => outbound.some((m) => m.id === requestId));
    return outbound.find((m) => m.id === requestId)!;
  };
  return {
    logic,
    outbound,
    slices,
    tells,
    invalid,
    control,
    asked,
    held,
    until,
    send,
    response,
    request: (method: string, params: unknown) => response(send(method, params)),
    /** Waits until the outbound deltas contain a delta the predicate accepts. */
    settled: (predicate: (delta: ThreadDelta) => boolean) => until(() => deltas(outbound).some(predicate)),
  };
}
const deltas = (outbound: Outbound[], threadId?: string): ThreadDelta[] =>
  outbound
    .filter((m) => m.method === "thread/delta" && (!threadId || m.params.threadId === threadId))
    .flatMap((m) => m.params.deltas as ThreadDelta[]);
const kinds = (list: ThreadDelta[]) => list.map((d) => d.kind);
const types = (fake: Fake) => fake.commands.map((c) => c.command.type);
/** The bridge sends some commands outside any request (child attach/detach); wait for one to arrive. */
const commandSeen = (fake: Fake, type: string) =>
  new Promise<void>((resolve) => {
    const check = () => (types(fake).includes(type) ? resolve() : setTimeout(check, 5));
    check();
  });

const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
const start = (threadId: string) => ({
  threadId,
  cwd: "/tmp",
  instructionMode: "append",
  options: { ...options, envVars: { BB_THREAD_ID: threadId } },
  dynamicTools: [],
});
const turn = (threadId: string, clientRequestId: string, text: string, extra: Record<string, unknown> = {}) => ({
  threadId,
  providerThreadId: SESSION,
  clientRequestId,
  input: [{ type: "text", text, mentions: [] }],
  options,
  ...extra,
});
const STALE = {
  code: -32001,
  message: expect.any(String),
  data: { recovery: { kind: "staleTurn", message: expect.any(String), retryable: false } },
};

let fake: Fake, daemon: DaemonClient, bridge: ReturnType<typeof bridgeUnderTest>, dataDir: string;
beforeEach(async () => {
  fake = await fakeDaemon();
  dataDir = mkdtempSync(join(tmpdir(), "prime-conformance-data-"));
  daemon = new DaemonClient(fake.path);
  bridge = bridgeUnderTest(daemon, dataDir);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(
    (
      await bridge.request("initialize", {
        protocolVersion: 2,
        client: { name: "bb", version: "1.0.0" },
        grammarVersions: [3, 3],
      })
    ).result,
  ).toEqual({
    protocolVersion: 2,
    capabilities: {
      sessionRestore: true,
      fork: "checkpoint",
      threadArchive: true,
      threadRename: true,
      approvalEnforcedBy: "provider",
      grammarVersions: [3, 3],
      steerMode: "inject",
      skills: { configure: true },
      commands: { list: true },
    },
  });
  fake.commands.length = 0;
});
afterEach(() => {
  expect(bridge.invalid).toEqual([]);
  daemon.close();
  fake.close();
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("bridge conformance", () => {
  it("a thread/start that fails after the daemon created its session kills that session and forgets the claim", async () => {
    fake.rejectModel = true;
    const failed = await bridge.request("thread/start", {
      ...start("thr_failstart"),
      options: { ...options, model: JSON.stringify(["fake", "fake-1"]) },
    });
    expect(failed.error?.message).toContain("Model not found");
    expect(fake.commands.map((c) => c.command.type)).toContain("kill");
    expect(fake.commands.find((c) => c.command.type === "kill")!.command).toMatchObject({ activeSessionId: SESSION });
    fake.rejectModel = false;
    fake.commands.length = 0;
    expect((await bridge.request("thread/start", start("thr_failstart"))).result).toMatchObject({
      providerThreadId: SESSION,
    });
  });

  it("rolls back a failed resume tool registration without killing or forgetting the session", async () => {
    const thread = "thr_resume_failure";
    await bridge.request("thread/start", start(thread));
    await bridge.request("thread/stop", {
      threadId: thread,
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.commands.length = 0;
    registration.fail = true;
    try {
      const failed = await bridge.request("thread/resume", { ...start(thread), providerThreadId: SESSION });
      expect(failed.error?.message).toContain("registry unavailable");
      expect(types(fake)).toContain("detach");
      expect(types(fake)).not.toContain("kill");
      registration.fail = false;
      expect(
        (await bridge.request("thread/resume", { ...start(thread), providerThreadId: SESSION })).result,
      ).toMatchObject({ providerThreadId: SESSION });
    } finally {
      registration.fail = false;
    }
  });

  it("a model selector that is not the picker's JSON pair says what is expected", async () => {
    await bridge.request("thread/start", start("thr_sel"));
    const bad = await bridge.request("turn/start", {
      ...turn("thr_sel", "creq_aaaaaaaaai", "hi"),
      options: { ...options, model: "fake-1" },
    });
    expect(bad.error?.message).toContain('expected ["<provider>","<model id>"]');
    expect(bad.error?.message).toContain("got fake-1");
  });

  it("thread/start creates, attaches and announces the identity before any delta; turn/start opens the turn, streams the run and closes it with a checkpoint", async () => {
    const started = await bridge.request("thread/start", start("thr_1"));
    expect(started.result).toEqual({ providerThreadId: SESSION, sessionRestorable: true });
    expect(types(fake)).toEqual(["create", "attach", "get_session_stats", "get_rlm_children", "get_commands"]);
    expect(fake.commands[0]!.command).toEqual({
      type: "create",
      config: { cwd: "/tmp", skills: [], appendSystemPrompt: [expect.stringContaining("`bb` is pre-imported")] },
      launchEnv: { BB_THREAD_ID: "thr_1" },
    });
    expect(fake.commands[1]!.command).toEqual({
      type: "attach",
      activeSessionId: "act-1",
      capabilities: ["attach_snapshot", "event_sequence"],
    });
    expect(bridge.outbound.map((m) => m.method ?? `response:${m.id}`)).toEqual([
      "response:r1",
      "thread/identity",
      "thread/delta",
      "thread/delta",
      "thread/delta",
      "response:r2",
    ]);
    expect(bridge.outbound[1]!.params).toEqual({
      threadId: "thr_1",
      providerThreadId: SESSION,
      sessionRestorable: true,
    });
    expect(deltas(bridge.outbound)).toEqual([
      { kind: "session.reset" },
      {
        kind: "contextWindow",
        used: 1200,
        size: 200000,
        estimated: false,
        snapshot: expect.objectContaining({ autoCompactAtTokens: 190000, usedTokens: 1200 }),
        attach: "currentOrLast",
      },
      {
        kind: "extension.state",
        extensionKind: "bb/provider-commands",
        payload: {
          commands: [
            { name: "compact", description: expect.any(String), inputHint: "[instructions]" },
            { name: "refine", description: expect.any(String) },
            { name: "goal", description: expect.any(String), inputHint: "[objective]" },
            {
              name: "autonomous",
              description: expect.any(String),
              inputHint: expect.stringContaining("--gate <command>"),
            },
            { name: "skill:agent-message", description: expect.any(String) },
            { name: "skill:agent-observe", description: expect.any(String) },
          ],
        },
      },
    ]);

    const before = bridge.outbound.length;
    fake.commands.length = 0;
    expect(
      (await bridge.request("turn/start", turn("thr_1", "creq_aaaaaaaaab", "Think briefly about why 6*7 is 42")))
        .result,
    ).toEqual({ threadId: "thr_1" });
    expect(fake.commands.map((c) => c.command)).toEqual([
      {
        type: "prompt",
        activeSessionId: "act-1",
        message: "Think briefly about why 6*7 is 42",
        images: [],
        streamingBehavior: "followUp",
      },
    ]);
    expect(deltas(bridge.outbound.slice(before))).toEqual([
      { kind: "turn.open", providerTurnId: "run:creq_aaaaaaaaab" },
      { kind: "input.accepted", clientRequestId: "creq_aaaaaaaaab", providerTurnId: "run:creq_aaaaaaaaab" },
    ]);

    const streaming = bridge.outbound.length;
    for (const f of firstRun("act-1")) fake.push(f);
    await bridge.settled((d) => d.kind === "turn.boundary");
    const run = deltas(bridge.outbound.slice(streaming));
    expect(kinds(run)).toEqual([
      "item.open",
      "item.textDelta",
      "item.textDelta",
      "item.textClose",
      "usage",
      "contextWindow",
      "item.open",
      "item.close",
      "item.open",
      "item.textDelta",
      "item.textClose",
      "usage",
      "contextWindow",
      "turn.boundary",
    ]);
    expect(run.every((d) => !("providerTurnId" in d) || d.providerTurnId === "run:creq_aaaaaaaaab")).toBe(true);
    expect(run[0]).toMatchObject({
      kind: "item.open",
      key: { providerItemId: "m5:text" },
      item: { type: "agentMessage" },
      providerTurnId: "run:creq_aaaaaaaaab",
    });
    expect(run[3]).toEqual({
      kind: "item.textClose",
      key: { providerItemId: "m5:text" },
      channel: "agentMessage",
      text: "6×7 is 42 because it's six groups of seven: 7+7+7+7+7+7 = 42.",
      providerTurnId: "run:creq_aaaaaaaaab",
    });
    const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
      totalTokens: input + output + cacheRead + cacheWrite,
      inputTokens: input,
      cachedInputTokens: cacheRead + cacheWrite,
      cacheReadInputTokens: cacheRead,
      cacheWriteInputTokens: cacheWrite,
      outputTokens: output,
      reasoningOutputTokens: 0,
    });
    expect(run[4]).toEqual({
      kind: "usage",
      total: tokens(4, 89, 721, 15943),
      last: tokens(4, 89, 721, 15943),
      modelContextWindow: 200000,
      providerTurnId: "run:creq_aaaaaaaaab",
    });
    expect(run[5]).toEqual({
      kind: "contextWindow",
      used: 16757,
      size: 200000,
      estimated: false,
      snapshot: expect.objectContaining({ autoCompactAtTokens: 190000, usedTokens: 16757 }),
      cost: { amount: 0.20395775, currency: "USD" },
      attach: "currentOrLast",
      providerTurnId: "run:creq_aaaaaaaaab",
    });
    expect(run[11]).toMatchObject({ kind: "usage", total: tokens(6, 92, 17385, 16041), last: tokens(2, 3, 16664, 98) });
    expect(run[12]).toMatchObject({ kind: "contextWindow", used: 16767, size: 200000, cost: { currency: "USD" } });
    expect((run[12] as { cost: { amount: number } }).cost.amount).toBeGreaterThan(0.20395775);
    expect(run[6]).toMatchObject({
      kind: "item.open",
      key: { providerItemId: "toolu_01E9HnfLcA5jeQDJwbuV7MjU" },
      item: { type: "tool", tool: "python_repl", args: { code: "print(6*7)" } },
      presentation: { icon: { glyph: "Code" }, title: "print(6*7) · ↑ 1 lines" },
    });
    expect(run[7]).toMatchObject({
      kind: "item.close",
      key: { providerItemId: "toolu_01E9HnfLcA5jeQDJwbuV7MjU" },
      status: "completed",
      resultText: "42",
    });
    expect(run.at(-1)).toEqual({
      kind: "turn.boundary",
      providerTurnId: "run:creq_aaaaaaaaab",
      status: "completed",
      providerCheckpointId: "last-act-1-assistant",
    });
    expect(fake.commands.at(-1)!.command).toEqual({
      type: "get_session_messages",
      activeSessionId: "act-1",
      start: -1,
      limit: 1,
      roles: ["assistant"],
    });
  });

  it("turn/steer against a finished turn is NO_ACTIVE_TURN with a staleTurn recovery and reaches no daemon", async () => {
    await bridge.request("thread/start", start("thr_2"));
    await bridge.request("turn/start", turn("thr_2", "creq_aaaaaaaaab", "hello"));
    for (const f of firstRun("act-1")) fake.push(f);
    await bridge.settled((d) => d.kind === "turn.boundary");
    fake.commands.length = 0;
    const stale = await bridge.request(
      "turn/steer",
      turn("thr_2", "creq_aaaaaaaaac", "wait", { expectedTurnId: "run:creq_aaaaaaaaab" }),
    );
    expect(stale.error).toEqual(STALE);
    expect(fake.commands).toEqual([]);
    const live = await bridge.request("turn/start", turn("thr_2", "creq_aaaaaaaaad", "again"));
    expect(live.result).toEqual({ threadId: "thr_2" });
    fake.push(frame("act-1", 100, { type: "agent_start" }));
    fake.push(
      frame("act-1", 101, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "x" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && d.providerTurnId === "run:creq_aaaaaaaaad");
    fake.commands.length = 0;
    expect(
      (
        await bridge.request(
          "turn/steer",
          turn("thr_2", "creq_aaaaaaaaae", "also this", { expectedTurnId: "run:creq_aaaaaaaaad" }),
        )
      ).result,
    ).toEqual({ threadId: "thr_2" });
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "steer", activeSessionId: "act-1", message: "also this", images: [] },
    ]);
    expect(deltas(bridge.outbound).at(-1)).toEqual({
      kind: "input.accepted",
      clientRequestId: "creq_aaaaaaaaae",
      providerTurnId: "run:creq_aaaaaaaaad",
    });
  });

  it("skill calls the kernel reports become their own rows in the cell's turn, from the SKILL.md the daemon names, and a cell with nothing else to show is hidden", async () => {
    const path = new URL("./fixtures/skills/fixture-search/SKILL.md", import.meta.url).pathname;
    fake.skillRows = [
      { name: "skill:fixture-search", source: "skill", sourceInfo: { path, source: "user" } },
      { name: "skill:own-builtin", source: "skill", sourceInfo: { path, source: "builtin" } },
    ];
    await bridge.request("thread/start", start("thr_skill"));
    await bridge.request("turn/start", turn("thr_skill", "creq_aaaaaaaaas", "go"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "call-s",
        toolName: "python_repl",
        args: { code: "await asyncio.gather(fixture_search.search('a'), fixture_search.search('b'))" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "call-s");
    // Prime's own skills are not instrumented; the user's are, named by module.
    expect(await kernel(SESSION, "skills")).toEqual({
      result: { fixture_search: new URL("./fixtures/skills/fixture-search", import.meta.url).pathname },
    });
    for (const [id, query] of [
      ["9:1", "Astro release"],
      ["9:2", "Bun release"],
    ] as const)
      await kernel(SESSION, "skill_call", {
        id,
        phase: "start",
        skill: "fixture_search",
        fn: "search",
        args: { query },
      });
    await kernel(SESSION, "skill_call", {
      id: "9:1",
      phase: "end",
      skill: "fixture_search",
      fn: "search",
      result: "7.4.14",
    });
    await kernel(SESSION, "skill_call", {
      id: "9:2",
      phase: "end",
      skill: "fixture_search",
      fn: "search",
      error: "RuntimeError: down",
    });
    await bridge.settled((d) => d.kind === "item.close" && "key" in d && d.key.providerItemId === "skill:9:2");
    const rows = deltas(bridge.outbound).filter((d) => "key" in d && String(d.key.providerItemId).startsWith("skill:"));
    expect(rows.map((d) => [d.kind, "key" in d && d.key.providerItemId])).toEqual([
      ["item.open", "skill:9:1"],
      ["item.open", "skill:9:2"],
      ["item.close", "skill:9:1"],
      ["item.close", "skill:9:2"],
    ]);
    expect(rows[0]).toMatchObject({ item: { type: "webSearch", queries: ["Astro release"] } });
    expect(rows[2]).toMatchObject({ status: "completed", resultText: "7.4.14" });
    expect(rows[3]).toMatchObject({ status: "failed", resultText: "RuntimeError: down" });
    fake.push(frame("act-1", 3, { type: "tool_execution_end", toolCallId: "call-s", result: { content: [] } }));
    await bridge.settled((d) => d.kind === "item.close" && "key" in d && d.key.providerItemId === "call-s");
    const cell = deltas(bridge.outbound).find(
      (d) => d.kind === "item.close" && "key" in d && d.key.providerItemId === "call-s",
    );
    expect(cell).toMatchObject({ presentation: { suppress: true } });
  });

  it("a turn whose cell is parked on a question stays open until the question is answered (bb shows a thread with a pending question as running)", async () => {
    await bridge.request("thread/start", start("thr_q"));
    await bridge.request("turn/start", turn("thr_q", "creq_aaaaaaaaaq", "ask"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "cq",
        toolName: "python_repl",
        args: { code: "x" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "cq");
    const answer = kernel(SESSION, "ask_user", { question: "Which?" });
    await bridge.until(() => bridge.outbound.some((m) => m.method === "interaction/request"));
    // the kernel moved the cell to the background: the agent's run ends while the question is still pending
    fake.push(frame("act-1", 3, { type: "agent_end" }));
    fake.push(
      frame("act-1", 4, { type: "session_action_update", actions: { queuedCount: 0, steering: [], followUps: [] } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(deltas(bridge.outbound).some((d) => d.kind === "turn.boundary")).toBe(false);
    const request = bridge.outbound.find((m) => m.method === "interaction/request")!;
    bridge.logic.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        result: { kind: "user_answer", answers: { q: { selected: [], freeText: "left" } } },
      }),
    );
    expect(await answer).toEqual({ result: "left" });
    await bridge.settled((d) => d.kind === "turn.boundary");
  });

  it("thread/backgroundTask/stop on a cell task aborts the background cell and keeps the thread attached", async () => {
    await bridge.request("thread/start", start("thr_bg"));
    fake.commands.length = 0;
    const stopped = await bridge.request("thread/backgroundTask/stop", {
      threadId: "thr_bg",
      providerThreadId: SESSION,
      familyId: "cell:abc",
    });
    expect(stopped.result).toEqual({});
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "abort", activeSessionId: "act-1", scope: "background_cell" },
    ]);
  });

  it("thread/stop interrupt aborts, waits for idle, settles the open cell and the turn before answering, then detaches", async () => {
    await bridge.request("thread/start", start("thr_3"));
    await bridge.request("turn/start", turn("thr_3", "creq_aaaaaaaaab", "sleep"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "await asyncio.sleep(60)" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    const before = bridge.outbound.length;
    fake.commands.length = 0;
    const stopped = await bridge.request("thread/stop", {
      threadId: "thr_3",
      providerThreadId: SESSION,
      intent: "interrupt",
      activeTurnId: "run:creq_aaaaaaaaab",
    });
    expect(stopped.result).toEqual({ ok: true });
    expect(types(fake)).toEqual([
      "get_connection_state",
      "abort",
      "wait_for_idle",
      "resume_queue",
      "get_session_messages",
      "detach",
    ]);
    expect(fake.commands[2]!.command).toEqual({ type: "wait_for_idle", activeSessionId: "act-1", timeoutMs: 5000 });
    const after = bridge.outbound.slice(before);
    expect(after.map((m) => m.method ?? `response:${m.id}`)).toEqual(["thread/delta", `response:${stopped.id}`]);
    expect(deltas(after)).toEqual([
      {
        kind: "item.close",
        key: { providerItemId: "call-1" },
        item: { type: "tool", tool: "python_repl", args: { code: "await asyncio.sleep(60)" } },
        presentation: {
          icon: { glyph: "Clock" },
          label: { pending: "Waiting", completed: "Waited" },
          tint: { dark: "#71717a", light: "#a1a1aa" },
        },
        status: "interrupted",
        providerTurnId: "run:creq_aaaaaaaaab",
      },
      {
        kind: "turn.boundary",
        providerTurnId: "run:creq_aaaaaaaaab",
        status: "interrupted",
        providerCheckpointId: expect.any(String),
      },
    ]);
    expect((await bridge.request("turn/start", turn("thr_3", "creq_aaaaaaaaac", "gone"))).error).toMatchObject({
      code: -32000,
      message: "prime daemon: session_not_attached",
    });
  });

  it("thread/stop interrupt during a compaction sends abort_compaction, not abort", async () => {
    await bridge.request("thread/start", start("thr_cp"));
    await bridge.request("turn/start", turn("thr_cp", "creq_aaaaaaaaab", "hi"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "1" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    fake.compacting = true;
    fake.commands.length = 0;
    await bridge.request("thread/stop", {
      threadId: "thr_cp",
      providerThreadId: SESSION,
      intent: "interrupt",
      activeTurnId: "run:creq_aaaaaaaaab",
    });
    expect(types(fake).slice(0, 3)).toEqual(["get_connection_state", "abort_compaction", "wait_for_idle"]);
  });

  it("a stale thread/stop is NO_ACTIVE_TURN and still releases the thread", async () => {
    await bridge.request("thread/start", start("thr_4"));
    await bridge.request("turn/start", turn("thr_4", "creq_aaaaaaaaab", "x"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "x" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    fake.commands.length = 0;
    expect(
      (
        await bridge.request("thread/stop", {
          threadId: "thr_4",
          providerThreadId: SESSION,
          intent: "interrupt",
          activeTurnId: "run:creq_aaaaaaaaaz",
        })
      ).error,
    ).toEqual(STALE);
    expect(types(fake)).toEqual(["detach"]);
  });

  it("session_closed interrupts the run, revives the session on its file and re-attaches under the new worker; a failed revival recommends a restart", async () => {
    await bridge.request("thread/start", start("thr_5"));
    await bridge.request("turn/start", turn("thr_5", "creq_aaaaaaaaab", "x"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "x" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    const before = bridge.outbound.length;
    fake.commands.length = 0;
    fake.push({
      type: "session_closed",
      activeSessionId: "act-1",
      reason: "killed",
      meta: { sequence: 1, cursor: { generation: "g", sequence: 1 } },
    });
    await bridge.settled(() => deltas(bridge.outbound.slice(before)).some((x) => x.kind === "contextWindow"));
    expect(deltas(bridge.outbound.slice(before))).toEqual([
      {
        kind: "item.close",
        key: { providerItemId: "call-1" },
        item: { type: "tool", tool: "python_repl", args: { code: "x" } },
        presentation: {
          icon: { glyph: "Code" },
          label: { pending: "Running", completed: "Ran" },
          title: "x \u00b7 \u2191 1 lines",
        },
        status: "interrupted",
        providerTurnId: "run:creq_aaaaaaaaab",
      },
      {
        kind: "turn.boundary",
        providerTurnId: "run:creq_aaaaaaaaab",
        status: "interrupted",
        providerCheckpointId: expect.any(String),
      },
      {
        kind: "contextWindow",
        used: 1200,
        size: 200000,
        estimated: false,
        snapshot: expect.objectContaining({ autoCompactAtTokens: 190000, usedTokens: 1200 }),
        attach: "currentOrLast",
      },
    ]);
    expect(fake.commands.map((c) => c.command)).toEqual(
      expect.arrayContaining([
        { type: "get_session_messages", activeSessionId: "act-1", start: -1, limit: 1, roles: ["assistant"] },
        {
          type: "create",
          sessionPath: fake.sessionFile,
          config: { cwd: "/tmp", skills: [], appendSystemPrompt: [expect.any(String)] },
          launchEnv: { BB_THREAD_ID: "thr_5" },
        },
      ]),
    );
    expect(fake.commands.at(-1)!.command).toEqual({
      type: "attach",
      activeSessionId: "act-2",
      capabilities: ["attach_snapshot", "event_sequence"],
    });
    expect(fake.commands).toHaveLength(3);
    fake.commands.length = 0;
    await bridge.request("turn/start", turn("thr_5", "creq_aaaaaaaaac", "after recovery"));
    expect(fake.commands.map((c) => c.command)).toEqual([
      {
        type: "prompt",
        activeSessionId: "act-2",
        message: "after recovery",
        images: [],
        streamingBehavior: "followUp",
      },
    ]);
    fake.push(frame("act-2", 1, { type: "agent_start" }));
    fake.push(frame("act-2", 2, { type: "agent_end", messages: [] }));
    await bridge.settled((d) => d.kind === "turn.boundary" && d.providerTurnId === "run:creq_aaaaaaaaac");

    fake.rejectCreate = true;
    fake.push({
      type: "session_closed",
      activeSessionId: "act-2",
      reason: "killed",
      meta: { sequence: 2, cursor: { generation: "g", sequence: 2 } },
    });
    await new Promise<void>((resolve) => {
      const check = () =>
        bridge.outbound.some((m) => m.method === "provider/recovery") ? resolve() : setTimeout(check, 5);
      check();
    });
    expect(bridge.outbound.at(-1)).toEqual({
      jsonrpc: "2.0",
      method: "provider/recovery",
      params: {
        threadId: "thr_5",
        kind: "restartRecommended",
        message: expect.stringContaining("Session file not found"),
        retryable: true,
      },
    });
    await bridge.request("thread/stop", {
      threadId: "thr_5",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
  });

  it("model/list reads the catalog through an in-memory client-owned session and mirrors the daemon's thinking ladder and tier rules", async () => {
    const listed = await bridge.request("model/list", { cwd: "/tmp" });
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "create", noSession: true, lifecycle: "client_owned", config: { cwd: "/tmp" } },
      { type: "get_available_models", activeSessionId: "catalog" },
      { type: "get_state", activeSessionId: "catalog" },
    ]);
    const { models, selectedOnlyModels } = listed.result;
    expect(selectedOnlyModels).toEqual([]);
    expect(models).toHaveLength(recorded("get_available_models").models.length);
    const byId = (provider: string, id: string) => models.find((m: any) => m.id === JSON.stringify([provider, id]));
    const effort = (m: any) => m.supportedReasoningEfforts.map((e: any) => e.reasoningEffort);
    const tiers = (m: any) => m.supportedServiceTiers.map((t: any) => t.id);
    expect(byId("anthropic", "claude-fable-5-1")).toEqual({
      id: '["anthropic","claude-fable-5-1"]',
      model: '["anthropic","claude-fable-5-1"]',
      displayName: "Claude Fable 5.1",
      routeProviderId: "anthropic",
      description: "anthropic · 1M context · $10/$50 per Mtok · images",
      reasoningDiscovery: "known",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map((reasoningEffort) => ({
        reasoningEffort,
        description: `Thinking: ${reasoningEffort}`,
      })),
      defaultReasoningEffort: "medium",
      supportedServiceTiers: [{ id: "default" }],
      isDefault: true,
    });
    expect(models.filter((m: any) => m.isDefault)).toHaveLength(1);
    expect(effort(byId("anthropic", "claude-opus-4-5"))).toEqual(["none", "low", "medium", "high"]);
    expect(effort(byId("anthropic", "claude-haiku-4-5"))).toEqual(["none", "low", "medium", "high"]);
    expect(byId("anthropic", "claude-haiku-4-5").displayName).toBe("Claude Haiku 4.5");
    expect(effort(byId("openai-codex", "gpt-5.5"))).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(byId("openai-codex", "gpt-5.5").defaultReasoningEffort).toBe("medium");
    expect(effort(byId("opencode-go", "kimi-k3"))).toEqual(["max"]);
    expect(byId("opencode-go", "kimi-k3").defaultReasoningEffort).toBe("max");
    expect(effort(byId("xai", "grok-code-fast-1"))).toEqual(["none"]);
    expect(byId("xai", "grok-code-fast-1").supportedReasoningEfforts[0]).toEqual({
      reasoningEffort: "none",
      description: "No extended thinking",
    });
    expect(tiers(byId("openai-codex", "gpt-5.5"))).toEqual(["default", "auto", "scale", "priority"]);
    expect(tiers(byId("openai-codex", "gpt-5.1"))).toEqual(["default", "auto", "scale"]);
    expect(tiers(byId("opencode-go", "gpt-6-luna"))).toEqual(["default"]);
    expect(tiers(byId("xai", "grok-4.6"))).toEqual(["default"]);
    fake.commands.length = 0;
    await bridge.request("model/list", { cwd: "/tmp" });
    expect(types(fake)).toEqual(["get_available_models", "get_state"]);
  });
  it("refreshes on each model/list when the daemon advertises model_catalog", async () => {
    daemon.close();
    fake.close();
    fake = await fakeDaemon({ ...HELLO, serverCapabilities: ["model_catalog"] });
    daemon = new DaemonClient(fake.path);
    bridge = bridgeUnderTest(daemon, dataDir);
    await bridge.request("initialize", {
      protocolVersion: 2,
      client: { name: "bb", version: "0.51.0" },
      grammarVersions: [3, 3],
    });
    const first = await bridge.request("model/list", { cwd: "/tmp" });
    expect(first.result.models.length).toBeGreaterThan(0);
    expect(types(fake)).toEqual(["create", "get_model_catalog", "get_available_models", "get_state"]);
    fake.commands.length = 0;
    await bridge.request("model/list", { cwd: "/tmp" });
    expect(types(fake)).toEqual(["get_model_catalog", "get_available_models", "get_state"]);
  });

  it("continues with available models when an advertised refresh is unknown or fails", async () => {
    daemon.close();
    fake.close();
    fake = await fakeDaemon({ ...HELLO, serverCapabilities: ["model_catalog"] });
    daemon = new DaemonClient(fake.path);
    bridge = bridgeUnderTest(daemon, dataDir);
    await bridge.request("initialize", {
      protocolVersion: 2,
      client: { name: "bb", version: "0.51.0" },
      grammarVersions: [3, 3],
    });
    fake.rejectCatalog = true;
    expect((await bridge.request("model/list", { cwd: "/tmp" })).result.models.length).toBeGreaterThan(0);
    fake.rejectCatalog = false;
    fake.missing.add("get_model_catalog");
    expect((await bridge.request("model/list", { cwd: "/tmp" })).result.models.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(daemon.unsupported.has("get_model_catalog")).toBe(true));
    fake.commands.length = 0;
    expect((await bridge.request("model/list", { cwd: "/tmp" })).result.models.length).toBeGreaterThan(0);
    expect(types(fake)).toEqual(["get_available_models", "get_state"]);
  });

  it("does not wait for a stalled refresh and handles a later rejection", async () => {
    daemon.close();
    fake.close();
    fake = await fakeDaemon({ ...HELLO, serverCapabilities: ["model_catalog"] });
    daemon = new DaemonClient(fake.path);
    bridge = bridgeUnderTest(daemon, dataDir);
    await bridge.request("initialize", {
      protocolVersion: 2,
      client: { name: "bb", version: "0.51.0" },
      grammarVersions: [3, 3],
    });
    fake.mute.add("get_model_catalog");
    const result = await bridge.request("model/list", { cwd: "/tmp" });
    expect(result.result.models.length).toBeGreaterThan(0);
    const refresh = fake.commands.find((c) => c.command.type === "get_model_catalog")!;
    expect(refresh).toBeDefined();
    fake.push({
      id: refresh.id,
      type: "response",
      command: "get_model_catalog",
      success: false,
      error: "refresh failed",
    });
    await vi.waitFor(() =>
      expect(vi.mocked(process.stderr.write)).toHaveBeenCalledWith(
        expect.stringContaining("catalog refresh trigger failed"),
      ),
    );
  });

  it("cleans up a fork whose tool registration fails while preserving the source", async () => {
    await bridge.request("thread/start", start("thr_fork_source"));
    fake.commands.length = 0;
    registration.fail = true;
    try {
      const failed = await bridge.request("thread/fork", {
        ...start("thr_fork_failed"),
        sourceProviderThreadId: SESSION,
        sourceProviderCheckpointId: "75501e2b",
      });
      expect(failed.error?.message).toContain("registry unavailable");
      expect(fake.commands.map((c) => c.command)).toContainEqual({ type: "kill", activeSessionId: FORKED });
      expect(types(fake)).toContain("detach");
      expect(
        (await bridge.request("turn/start", turn("thr_fork_source", "creq_aaaaaaaaab", "still here"))).result,
      ).toMatchObject({ threadId: "thr_fork_source" });
      registration.fail = false;
      expect(
        (
          await bridge.request("thread/fork", {
            ...start("thr_fork_failed"),
            sourceProviderThreadId: SESSION,
            sourceProviderCheckpointId: "75501e2b",
          })
        ).result,
      ).toMatchObject({ providerThreadId: FORKED });
    } finally {
      registration.fail = false;
    }
  });

  it("thread/fork copies the source onto a worker, forks the copy at the checkpoint, claims the forked session and removes the copy", async () => {
    await bridge.request("thread/start", start("thr_src"));
    fake.commands.length = 0;
    const before = bridge.outbound.length;
    const forked = await bridge.request("thread/fork", {
      ...start("thr_fork"),
      sourceProviderThreadId: SESSION,
      sourceProviderCheckpointId: "75501e2b",
    });
    expect(forked.result).toEqual({ providerThreadId: FORKED, sessionRestorable: true });
    expect(types(fake)).toEqual([
      "create",
      "export_jsonl",
      "create",
      "fork",
      "get_state",
      "attach",
      "get_session_stats",
      "get_rlm_children",
      "get_commands",
    ]);
    const config = { cwd: "/tmp", skills: [], appendSystemPrompt: [expect.any(String)] };
    expect(fake.commands[0]!.command).toEqual({ type: "create", sessionPath: fake.sessionFile, config });
    const copy = String(fake.commands[1]!.command.outputPath);
    expect(fake.commands[1]!.command).toEqual({ type: "export_jsonl", activeSessionId: "act-2", outputPath: copy });
    expect(copy.startsWith(fake.dir + "/")).toBe(true);
    expect(copy).not.toBe(fake.sessionFile);
    expect(fake.commands[2]!.command).toEqual({
      type: "create",
      sessionPath: copy,
      config,
      launchEnv: { BB_THREAD_ID: "thr_fork" },
    });
    expect(fake.commands[3]!.command).toEqual({
      type: "fork",
      activeSessionId: "act-3",
      entryId: "75501e2b",
      position: "at",
    });
    expect(fake.commands[4]!.command).toEqual({ type: "get_state", activeSessionId: "act-3" });
    expect(fake.commands[5]!.command).toMatchObject({ type: "attach", activeSessionId: "act-3" });
    expect(existsSync(copy)).toBe(false);
    expect(bridge.outbound.slice(before).find((m) => m.method === "thread/identity")!.params).toEqual({
      threadId: "thr_fork",
      providerThreadId: FORKED,
      sessionRestorable: true,
    });

    fake.commands.length = 0;
    await bridge.request("turn/start", {
      ...turn("thr_fork", "creq_aaaaaaaaab", "on the fork"),
      providerThreadId: FORKED,
    });
    await bridge.request("turn/start", turn("thr_src", "creq_aaaaaaaaac", "on the source"));
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "prompt", activeSessionId: "act-3", message: "on the fork", images: [], streamingBehavior: "followUp" },
      { type: "prompt", activeSessionId: "act-1", message: "on the source", images: [], streamingBehavior: "followUp" },
    ]);
  });

  it("thread/fork without a checkpoint forks at the copy's last entry", async () => {
    await bridge.request("thread/start", start("thr_src"));
    fake.commands.length = 0;
    await bridge.request("thread/fork", { ...start("thr_fork"), sourceProviderThreadId: SESSION });
    expect(types(fake).slice(0, 5)).toEqual(["create", "export_jsonl", "create", "get_session_messages", "fork"]);
    expect(fake.commands[3]!.command).toEqual({
      type: "get_session_messages",
      activeSessionId: "act-3",
      start: -1,
      limit: 1,
      roles: ["*"],
    });
    expect(fake.commands[4]!.command).toEqual({
      type: "fork",
      activeSessionId: "act-3",
      entryId: "last-act-3-*",
      position: "at",
    });
  });

  it("session_binding rebinds the thread to the replacement worker without interrupting the run; frames from the old worker are ignored", async () => {
    await bridge.request("thread/start", start("thr_6"));
    await bridge.request("turn/start", turn("thr_6", "creq_aaaaaaaaab", "x"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "python_repl",
        args: { code: "x" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    const before = bridge.outbound.length;
    fake.commands.length = 0;
    fake.push({
      type: "session_binding",
      previousActiveSessionId: "act-1",
      activeSessionId: "act-9",
      sessionId: SESSION,
      sessionFile: fake.sessionFile,
    });
    await bridge.settled(() => deltas(bridge.outbound.slice(before)).some((d) => d.kind === "contextWindow"));
    expect(deltas(bridge.outbound.slice(before))).toEqual([
      {
        kind: "contextWindow",
        used: 1200,
        size: 200000,
        estimated: false,
        snapshot: expect.objectContaining({ autoCompactAtTokens: 190000, usedTokens: 1200 }),
        attach: "currentOrLast",
      },
    ]);
    expect(fake.commands.map((c) => c.command)).toEqual([
      {
        type: "create",
        sessionPath: fake.sessionFile,
        config: { cwd: "/tmp", skills: [], appendSystemPrompt: [expect.any(String)] },
        launchEnv: { BB_THREAD_ID: "thr_6" },
      },
      { type: "attach", activeSessionId: "act-2", capabilities: ["attach_snapshot", "event_sequence"] },
    ]);

    fake.commands.length = 0;
    fake.push(frame("act-1", 3, { type: "agent_end", messages: [] }));
    fake.push(frame("act-2", 1, { type: "agent_end", messages: [] }));
    await bridge.settled((d) => d.kind === "turn.boundary");
    expect(deltas(bridge.outbound).filter((d) => d.kind === "turn.boundary")).toEqual([
      {
        kind: "turn.boundary",
        providerTurnId: "run:creq_aaaaaaaaab",
        status: "completed",
        providerCheckpointId: expect.any(String),
      },
    ]);
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "get_state", activeSessionId: "act-2" },
      { type: "get_session_messages", activeSessionId: "act-2", start: -1, limit: 1, roles: ["assistant"] },
    ]);
    await bridge.request("turn/start", turn("thr_6", "creq_aaaaaaaaac", "y"));
    expect(fake.commands.at(-1)!.command).toMatchObject({ type: "prompt", activeSessionId: "act-2" });
  });

  it("thread/resume refuses an unknown thread, a foreign providerThreadId and a missing session file, and revives a released thread on its file", async () => {
    const unknown = await bridge.request("thread/resume", { ...start("thr_7"), providerThreadId: SESSION });
    expect(unknown.error).toMatchObject({ code: -32000, message: "prime daemon: unknown_session" });
    await bridge.request("thread/start", start("thr_7"));
    await bridge.request("thread/stop", {
      threadId: "thr_7",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.commands.length = 0;
    const foreign = await bridge.request("thread/resume", { ...start("thr_7"), providerThreadId: "someone-else" });
    expect(foreign.error).toMatchObject({ code: -32000, message: "prime daemon: identity_mismatch" });
    rmSync(fake.sessionFile);
    const gone = await bridge.request("thread/resume", { ...start("thr_7"), providerThreadId: SESSION });
    expect(gone.error).toEqual({
      code: -32002,
      message: `prime daemon: session_file_missing: ${fake.sessionFile}`,
      data: { recovery: { kind: "sessionArchived", message: expect.any(String), retryable: false } },
    });
    expect(fake.commands).toEqual([]);

    writeFileSync(fake.sessionFile, "");
    const resumed = await bridge.request("thread/resume", { ...start("thr_7"), providerThreadId: SESSION });
    expect(resumed.result).toEqual({ providerThreadId: SESSION, sessionRestorable: true });
    expect(types(fake)).toEqual(["create", "attach", "get_session_stats", "get_rlm_children", "get_commands"]);
    expect(fake.commands[0]!.command).toMatchObject({ type: "create", sessionPath: fake.sessionFile });
    expect(fake.commands[1]!.command).toMatchObject({ type: "attach", activeSessionId: "act-2" });
    expect(
      (await bridge.request("thread/resume", { ...start("thr_7"), providerThreadId: SESSION })).error,
    ).toMatchObject({
      message: "prime daemon: already_attached",
    });
  });

  it("a thread resumed while the daemon's run is still going (bb restarted mid-turn) re-adopts that run: it renders and closes with a boundary, nothing is aborted", async () => {
    fake.streaming = true;
    writeFileSync(fake.sessionFile, "");
    const before = bridge.outbound.length;
    await bridge.request("thread/start", start("thr_adopt"));
    fake.push(frame("act-1", 1, { type: "agent_end" }));
    await bridge.settled((d) => d.kind === "turn.boundary");
    const sent = deltas(bridge.outbound.slice(before));
    expect(sent.find((d) => d.kind === "turn.open")).toMatchObject({ providerTurnId: "attach:0" });
    expect(sent.at(-1)).toMatchObject({ kind: "turn.boundary", providerTurnId: "attach:0", status: "completed" });
    expect(types(fake)).not.toContain("abort");
  });

  it("a newer logic takes over from the older one's state: a run blocks the handover, then the thread keeps mirroring, once", async () => {
    await bridge.request("thread/start", start("thr_swap"));
    expect(bridge.logic.idle()).toBe(true);
    await bridge.request("turn/start", turn("thr_swap", "creq_aaaaaaaaab", "go"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "python_repl",
        args: { code: "1" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "c1");
    expect(bridge.logic.idle()).toBe(false);
    fake.push(frame("act-1", 3, { type: "tool_execution_end", toolCallId: "c1", result: { content: [] } }));
    fake.push(frame("act-1", 4, { type: "agent_end" }));
    await bridge.until(() => bridge.logic.idle());

    const state = bridge.logic.state();
    expect(state.setup.map((a) => a.method)).toEqual(["initialize"]);
    expect(state.threads).toMatchObject([
      { method: "thread/resume", params: { threadId: "thr_swap", providerThreadId: SESSION } },
    ]);
    await bridge.logic.close();
    const oldCount = bridge.outbound.length;

    const next = bridgeUnderTest(new DaemonClient(fake.path), dataDir, true);
    await next.logic.restore(state);
    await next.request("turn/start", turn("thr_swap", "creq_aaaaaaaaac", "again"));
    fake.push(frame("act-2", 105, { type: "agent_start" }));
    fake.push(
      frame("act-2", 106, {
        type: "tool_execution_start",
        toolCallId: "c2",
        toolName: "python_repl",
        args: { code: "2" },
      }),
    );
    await next.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "c2");
    const opened = (outbound: typeof next.outbound, id: string) =>
      deltas(outbound).filter((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === id);
    expect(opened(next.outbound, "c2")).toHaveLength(1);
    expect(bridge.outbound.length).toBe(oldCount);
    expect(next.logic.state().threads).toHaveLength(1);
    expect(next.invalid).toEqual([]);
  });

  describe("the shim with the real bridge logic", () => {
    const rig = (artifactHome?: string) => {
      const lines: Outbound[] = [];
      const make: LogicFactory = (host) =>
        createPrimeLogic(
          new DaemonClient(fake.path),
          (line) => host.write(line),
          undefined,
          undefined,
          async () => undefined,
        );
      let announced: { id: string; module: string } | undefined;
      const shim = new BridgeShim({
        factory: make,
        buildId: "old",
        write: (line) => lines.push(JSON.parse(line)),
        load: async () => ({ LOGIC_CONTRACT, createLogic: make }),
        ...(artifactHome ? {} : { newest: () => announced }),
      });
      const shimData = artifactHome ? join(artifactHome, "plugins", "provider-prime", "bridge-data") : dataDir;
      shim.start({ pluginId: "provider-prime", dataDir: shimData, tempDir: dataDir }, 3_600_000);
      let n = 0;
      const ask = async (method: string, params: unknown) => {
        const id = `shim${++n}`;
        shim.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        for (let i = 0; i < 300 && !lines.some((m) => m.id === id); i++) await new Promise((r) => setTimeout(r, 10));
        return lines.find((m) => m.id === id)!;
      };
      return { lines, shim, ask, install: () => (announced = { id: "new", module: "/builds/new/host.mjs" }) };
    };
    const init = { protocolVersion: 2, client: { name: "bb", version: "1.0.0" }, grammarVersions: [3, 3] };

    it("swaps real bridge logics: the thread is attached again by the new logic, and keeps working through the same shim", async () => {
      const { lines, shim, ask, install } = rig();
      expect((await ask("initialize", init)).result).toBeDefined();
      expect((await ask("thread/start", start("thr_e2e"))).result).toMatchObject({ providerThreadId: SESSION });
      const before = lines.filter((m) => m.method === "thread/identity").length;
      install();
      expect(await shim.handover()).toBe("swapped");
      expect(lines.filter((m) => m.method === "thread/identity").length).toBeGreaterThan(before);
      expect((await ask("turn/start", turn("thr_e2e", "creq_aaaaaaaaaz", "after the swap"))).result).toEqual({
        threadId: "thr_e2e",
      });
      expect(fake.commands.some((c) => c.command.type === "prompt" && c.command.message === "after the swap")).toBe(
        true,
      );
      await shim.close();
    });

    it("an adopted thread reattaches on successive artifact installs without restarting the shim", async () => {
      const home = join(dataDir, "scratch-home");
      const artifacts = join(home, "plugin-host-artifacts", "provider-prime");
      mkdirSync(artifacts, { recursive: true });
      const { lines, shim, ask } = rig(home);
      try {
        await ask("initialize", init);
        const marked = start("thr_adopt_reload");
        marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
        expect((await ask("thread/start", marked)).result).toMatchObject({ providerThreadId: SESSION });
        await ask("turn/start", turn("thr_adopt_reload", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
        const identities = () => lines.filter((m) => m.method === "thread/identity").length;
        const before = identities();
        for (const [i, id] of ["newer", "latest"].entries()) {
          const build = join(artifacts, id);
          mkdirSync(build);
          writeFileSync(join(build, "host.mjs"), "// installed artifact");
          await vi.waitFor(() => expect(identities()).toBe(before + i + 1));
        }
      } finally {
        await shim.close();
      }
    });

    it("tells a thread the new logic cannot attach again, after one retry, and keeps the others", async () => {
      const { lines, shim, ask, install } = rig();
      await ask("initialize", init);
      await ask("thread/start", start("thr_lost"));
      install();
      fake.rejectCreate = true;
      expect(await shim.handover()).toBe("swapped");
      fake.rejectCreate = false;
      expect(
        deltas(lines, "thr_lost").some(
          (d) => d.kind === "provider.warning" && d.summary.includes("lost the link to this session"),
        ),
      ).toBe(true);
      await shim.close();
    });
  });

  it("archiving a thread unloads its live worker (the file stays) unless another client is attached or a turn runs", async () => {
    await bridge.request("thread/start", start("thr_arch"));
    fake.listed = [{ activeSessionId: "act-1", sessionId: SESSION, attachedClients: 1, activity: "idle" }];
    await bridge.request("thread/archive", { threadId: "thr_arch", providerThreadId: SESSION });
    expect(types(fake)).toContain("detach");
    expect(types(fake)).not.toContain("kill");

    await bridge.request("thread/start", start("thr_arch"));
    fake.listed = [{ activeSessionId: "act-1", sessionId: SESSION, attachedClients: 0, activity: "idle" }];
    await bridge.request("thread/archive", { threadId: "thr_arch", providerThreadId: SESSION });
    expect(fake.commands.filter((c) => c.command.type === "kill").map((c) => c.command)).toEqual([
      expect.objectContaining({ type: "kill", activeSessionId: "act-1" }),
    ]);
  });

  it("a daemon that dies mid-turn (socket closed, nothing listening) ends the run with a warning and an interrupted boundary at once, without waiting for the reconnect", async () => {
    await bridge.request("thread/start", start("thr_gone"));
    await bridge.request("turn/start", turn("thr_gone", "creq_aaaaaaaaaj", "work"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    await bridge.settled((d) => d.kind === "turn.open");
    const before = bridge.outbound.length;
    fake.mute.add("get_session_messages");
    fake.close();
    await bridge.settled((d) => d.kind === "turn.boundary");
    const sent = deltas(bridge.outbound.slice(before));
    expect(sent.find((d) => d.kind === "provider.warning")).toMatchObject({
      summary: "The Prime daemon stopped answering; the run was interrupted",
    });
    expect(sent.at(-1)).toMatchObject({ kind: "turn.boundary", status: "interrupted" });
  });

  it("a resumed thread joins the live worker that already holds its session instead of failing", async () => {
    await bridge.request("thread/start", start("thr_held"));
    await bridge.request("thread/stop", {
      threadId: "thr_held",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.heldBy = "tui-worker";
    fake.commands.length = 0;
    const resumed = await bridge.request("thread/resume", { ...start("thr_held"), providerThreadId: SESSION });
    expect(resumed.result).toEqual({ providerThreadId: SESSION, sessionRestorable: true });
    expect(types(fake).slice(0, 3)).toEqual(["create", "get_state", "attach"]);
    expect(fake.commands[1]!.command).toEqual({ type: "get_state", activeSessionId: "tui-worker" });
    expect(fake.commands[2]!.command).toMatchObject({ type: "attach", activeSessionId: "tui-worker" });
  });

  it("a thread started with the resume marker opens that session file and shows its transcript at the first turn/start without prompting the daemon", async () => {
    fake.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
    ];
    const marked = start("thr_open");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    const started = await bridge.request("thread/start", marked);
    expect(started.result).toEqual({ providerThreadId: SESSION, sessionRestorable: true });
    expect(fake.commands[0]!.command).toMatchObject({ type: "create", sessionPath: fake.sessionFile });
    fake.commands.length = 0;
    const before = bridge.outbound.length;
    await bridge.request("turn/start", turn("thr_open", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    expect(types(fake)).toEqual([]);
    await bridge.settled(() => JSON.stringify(deltas(bridge.outbound.slice(before))).includes("earlier answer"));
    const shown = deltas(bridge.outbound.slice(before));
    expect(JSON.stringify(shown)).toContain("earlier answer");
    expect(bridge.tells).toEqual([["thr_open", "hi", "auto"]]);
    expect(JSON.stringify(shown)).not.toContain("**You**");
    expect(JSON.stringify(shown)).toContain("creq_baaaaaaaaa");
    await bridge.request("turn/start", turn("thr_open", "creq_aaaaaaaaac", "next"));
    expect(types(fake)).toContain("prompt");
  });

  it("when bb refuses to show a history prompt as the user's message, the prompts are shown as quotes instead", async () => {
    const refusing = bridge;
    refusing.control.refuse = "HTTP 409";
    fake.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
    ];
    const marked = start("thr_refused");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    await refusing.request("thread/start", marked);
    await refusing.request("turn/start", turn("thr_refused", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await refusing.settled((d) => JSON.stringify(d).includes("earlier answer"));
    expect(JSON.stringify(deltas(refusing.outbound))).toContain("**You**");
  });

  it("a session another client runs is not aborted, renamed, re-modeled or unloaded by its bb thread's lifecycle", async () => {
    fake.streaming = true;
    fake.history = [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "the turn in progress" },
    ];
    const marked = start("thr_adopted");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    marked.options.model = JSON.stringify(["anthropic", "claude-opus-5-5"]);
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_adopted", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "python_repl",
        args: { code: "sleep(60)" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "c1");
    fake.commands.length = 0;
    const base = { threadId: "thr_adopted", providerThreadId: SESSION };
    await bridge.request("thread/name/set", { ...base, title: "notes app" });
    bridge.control.live = false;
    await bridge.request("thread/stop", { ...base, intent: "interrupt", activeTurnId: "attach:0/run" });
    await bridge.request("thread/archive", base);
    const sent = types(fake);
    for (const forbidden of [
      "abort",
      "abort_compaction",
      "rename",
      "set_model",
      "set_thinking_level",
      "kill",
      "cancel_rlm_child",
    ])
      expect(sent).not.toContain(forbidden);
  });

  it("the Stop button, a stop of a thread that is still live, aborts an adopted session and resumes its queue", async () => {
    fake.streaming = true;
    fake.history = [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "the turn in progress" },
    ];
    const marked = start("thr_stop");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_stop", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "python_repl",
        args: { code: "sleep(60)" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "c1");
    const run = deltas(bridge.outbound).findLast((d) => d.kind === "item.open")!.providerTurnId!;
    fake.commands.length = 0;
    bridge.control.live = true;
    await bridge.request("thread/stop", {
      threadId: "thr_stop",
      providerThreadId: SESSION,
      intent: "interrupt",
      activeTurnId: run,
    });
    expect(types(fake)).toEqual(expect.arrayContaining(["abort", "resume_queue"]));
  });

  it("a thread attached to a session that has already used tokens counts them all: usage and cost start from the session's lifetime totals", async () => {
    fake.stats = { tokens: { input: 10, output: 20, cacheRead: 300, cacheWrite: 40, total: 370 }, cost: 0.5 };
    await bridge.request("thread/start", start("thr_usage"));
    const usage = deltas(bridge.outbound).find((d) => d.kind === "usage");
    expect(usage).toMatchObject({
      total: {
        totalTokens: 370,
        inputTokens: 10,
        cacheReadInputTokens: 300,
        cacheWriteInputTokens: 40,
        outputTokens: 20,
      },
    });
  });

  it("a session that is working when it is opened shows its run in progress: the thread goes active, the tool and the prompt are mirrored", async () => {
    fake.streaming = true;
    fake.history = [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "the turn in progress" },
    ];
    const marked = start("thr_working");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_working", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.settled((d) => JSON.stringify(d).includes("answer"));
    await bridge.until(() => bridge.tells.length === 2);
    expect(bridge.tells.map((t) => [t[1], t[2]])).toEqual([
      ["question", "auto"],
      ["the turn in progress", "steer"],
    ]);
    fake.push(
      frame("act-1", 1, {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "python_repl",
        args: { code: "sleep(60)" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "c1");
    const all = deltas(bridge.outbound);
    const opens = all.filter((d) => d.kind === "turn.open");
    const last = opens.at(-1)!;
    expect(last.providerTurnId).toMatch(/^attach:/);
    expect(all.some((d) => d.kind === "turn.boundary" && d.providerTurnId === last.providerTurnId)).toBe(false);
    expect(all.findLast((d) => d.kind === "item.open")).toMatchObject({ providerTurnId: last.providerTurnId });
  });

  it("history shows a compaction marker where the session was compacted", async () => {
    fake.history = [
      { role: "user", content: "old" },
      { role: "assistant", content: [{ type: "text", text: "before" }] },
      { role: "compactionSummary", summary: "what happened", tokensBefore: 5000 } as never,
      { role: "user", content: "new" },
      { role: "assistant", content: [{ type: "text", text: "after" }] },
    ];
    const marked = start("thr_compacted");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_compacted", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.settled((d) => JSON.stringify(d).includes("after"));
    expect(deltas(bridge.outbound).some((d) => d.kind === "context.compacted")).toBe(true);
  });

  it("the Stop button on an adopted thread aborts the session, says bb stopped following it, and lets go (bb forgets the thread on the provider after a stop)", async () => {
    fake.streaming = true;
    fake.history = [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "the turn in progress" },
    ];
    const marked = start("thr_follow");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_follow", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.until(() => bridge.tells.length === 2);
    const run = deltas(bridge.outbound)
      .filter((d) => d.kind === "turn.open")
      .at(-1)!.providerTurnId!;
    fake.commands.length = 0;
    bridge.control.live = true;
    await bridge.request("thread/stop", {
      threadId: "thr_follow",
      providerThreadId: SESSION,
      intent: "interrupt",
      activeTurnId: run,
    });
    expect(types(fake)).toEqual(expect.arrayContaining(["abort", "resume_queue", "detach"]));
    expect(JSON.stringify(deltas(bridge.outbound))).toContain("bb stopped following this session");
    fake.commands.length = 0;
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(types(fake)).toEqual([]);
  });

  describe("the bounded idle wait for an ambiguous run end", () => {
    const thread = "thr_stale_end";
    const answer = (id: string, command: string, data: unknown) =>
      fake.push({ id, type: "response", command, success: true, data });
    const calls = (command: string) => fake.commands.filter((row) => row.command.type === command);
    const request = async (command: string, index = 0) => {
      await vi.waitFor(() => expect(calls(command).length).toBeGreaterThan(index));
      return calls(command)[index]!;
    };
    const boundary = () => deltas(bridge.outbound).filter((d) => d.kind === "turn.boundary");
    async function ending() {
      await bridge.request("thread/start", start(thread));
      await bridge.request("turn/start", turn(thread, "creq_aaaaaaaaab", "first"));
      fake.push(frame("act-1", 1, { type: "agent_start" }));
      await bridge.settled((d) => d.kind === "turn.open");
      fake.commands.length = 0;
      fake.noActionUpdate = true;
      fake.mute.add("get_state");
      fake.mute.add("wait_for_idle");
      fake.push(frame("act-1", 2, { type: "agent_end" }));
      answer((await request("get_state")).id, "get_state", { isStreaming: true });
      const wait = await request("wait_for_idle");
      expect(wait.command).toEqual({ type: "wait_for_idle", activeSessionId: "act-1", timeoutMs: 5000 });
      return wait;
    }

    it("closes after a silent idle transition and makes the next input a new turn", async () => {
      const wait = await ending();
      expect(boundary()).toHaveLength(0);
      answer(wait.id, "wait_for_idle", null);
      answer((await request("get_state", 1)).id, "get_state", {
        isStreaming: false,
        sessionActions: { queuedCount: 0 },
      });
      await bridge.settled((d) => d.kind === "turn.boundary");
      expect(boundary()).toHaveLength(1);
      await bridge.request("turn/start", turn(thread, "creq_aaaaaaaaac", "next"));
      await bridge.settled((d) => d.kind === "input.accepted" && d.clientRequestId === "creq_aaaaaaaaac");
      expect(deltas(bridge.outbound)).toContainEqual({
        kind: "input.accepted",
        clientRequestId: "creq_aaaaaaaaac",
        providerTurnId: "run:creq_aaaaaaaaac",
      });
    });

    it.each(["steering", "followUps"])("does not close while %s remains queued after the wait", async (lane) => {
      const wait = await ending();
      // Another state update cannot create a second waiter for the same ending.
      fake.push(frame("act-1", 3, { type: "session_action_update", actions: { queuedCount: 1 } }));
      answer((await request("get_state", 1)).id, "get_state", {
        isStreaming: false,
        sessionActions: { queuedCount: 1 },
      });
      answer(wait.id, "wait_for_idle", null);
      answer((await request("get_state", 2)).id, "get_state", { isStreaming: false, sessionActions: { [lane]: [{}] } });
      // A steer is still accepted into the original turn, proving it did not close.
      const reply = await bridge.request(
        "turn/steer",
        turn(thread, "creq_aaaaaaaaac", "next", { expectedTurnId: "run:creq_aaaaaaaaab" }),
      );
      expect(reply.result).toEqual({ threadId: thread });
      expect(boundary()).toHaveLength(0);
      expect(calls("wait_for_idle")).toHaveLength(1);
    });

    it("ignores a previous wait even if a continuation ends under the same run handle", async () => {
      const first = await ending();
      fake.push(frame("act-1", 3, { type: "agent_start" }));
      fake.push(frame("act-1", 4, { type: "agent_end" }));
      answer((await request("get_state", 1)).id, "get_state", { isStreaming: true });
      const second = await request("wait_for_idle", 1);
      answer(first.id, "wait_for_idle", null);
      await bridge.request("provider/health", {});
      expect(calls("get_state")).toHaveLength(2);
      expect(boundary()).toHaveLength(0);
      answer(second.id, "wait_for_idle", null);
      answer((await request("get_state", 2)).id, "get_state", { isStreaming: false });
      await bridge.settled((d) => d.kind === "turn.boundary");
    });

    it.each(["timeout", "detach"])("does not publish an idle boundary after %s", async (reason) => {
      const wait = await ending();
      if (reason === "detach") {
        await bridge.request("thread/stop", {
          threadId: thread,
          providerThreadId: SESSION,
          intent: "release",
          activeTurnId: null,
        });
      }
      answer(wait.id, "wait_for_idle", reason === "timeout" ? { timedOut: true } : null);
      await bridge.request("provider/health", {});
      expect(boundary()).toHaveLength(0);
      expect(calls("get_state")).toHaveLength(1);
      expect(calls("wait_for_idle")).toHaveLength(1);
    });
  });

  it("a steer the daemon takes by ending the run and starting the next at once stays inside one bb turn", async () => {
    await bridge.request("thread/start", start("thr_steer"));
    const msg = (n: number, role: string, text: string) =>
      frame("act-1", n, { type: "message_start", message: { role, content: [{ type: "text", text }] } });
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(msg(2, "user", "first"));
    await bridge.until(() => bridge.tells.length === 1);
    fake.push(frame("act-1", 3, { type: "agent_end" }));
    fake.push(frame("act-1", 4, { type: "agent_start" }));
    fake.push(msg(5, "user", "second"));
    await bridge.until(() => bridge.tells.length === 2);
    expect(bridge.tells.map((t) => t[2])).toEqual(["auto", "steer"]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const all = deltas(bridge.outbound);
    expect(all.filter((d) => d.kind === "turn.open")).toHaveLength(1);
    expect(all.filter((d) => d.kind === "turn.boundary")).toHaveLength(0);
  });

  it("changed bb instructions reach a live worker as a note when the thread is resumed, once", async () => {
    const withText = (text: string) => {
      const p = start("thr_instr");
      p.options.instructions = text;
      return { ...p, providerThreadId: SESSION };
    };
    await bridge.request("thread/start", withText("be brief"));
    await bridge.request("thread/stop", {
      threadId: "thr_instr",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.commands.length = 0;
    await bridge.request("thread/resume", withText("be brief"));
    expect(types(fake)).not.toContain("append_custom_message");
    await bridge.request("thread/stop", {
      threadId: "thr_instr",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.commands.length = 0;
    await bridge.request("thread/resume", withText("be brief and polite"));
    const note = fake.commands.find((c) => c.command.type === "append_custom_message");
    expect(JSON.stringify(note!.command)).toContain("be brief and polite");
    await bridge.request("thread/stop", {
      threadId: "thr_instr",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.commands.length = 0;
    await bridge.request("thread/resume", withText("be brief and polite"));
    expect(types(fake)).not.toContain("append_custom_message");
  });

  it("a parent opened with subagents already working gets them: ones the record calls running and ones it calls done while the roster still shows them running; finished ones stay out", async () => {
    const child = (id: string, status: string) => ({
      id,
      status,
      activeSessionId: `act-${id}`,
      sessionName: id,
      label: `task ${id}`,
    });
    const row = (id: string, status: string) => ({
      agentId: `act-${id}`,
      status,
      summary: { sessionId: `s-${id}`, rlmChildId: id },
    });
    fake.children = [
      child("a", "running"),
      child("b", "done"),
      child("c", "done"),
      child("d", "cancelled"),
      child("e", "done"),
    ];
    fake.roster = [
      row("a", "running"),
      row("b", "running"),
      row("c", "idle"),
      row("d", "running"),
      { ...row("e", "idle"), summary: { sessionId: "s-e", rlmChildId: "e", pendingBackgroundCompletions: 1 } },
    ];
    await bridge.request("thread/start", start("thr_kids"));
    const open = deltas(bridge.outbound)
      .filter((d) => d.kind === "item.open" && "item" in d && d.item.type === "delegation")
      .map((d) => (d as { item: { label: string } }).item.label);
    expect(open.sort()).toEqual(["a: task a", "b: task b", "e: task e"]);
  });

  it("a parent whose subagent is always working still swaps: a running child does not make the process busy", async () => {
    const child = { id: "w", status: "running", activeSessionId: "act-w", sessionName: "w", label: "task w" };
    fake.children = [child];
    fake.roster = [{ agentId: "act-w", status: "running", summary: { sessionId: "s-w", rlmChildId: "w" } }];
    await bridge.request("thread/start", start("thr_family"));
    await bridge.settled((d) => d.kind === "item.open" && "item" in d && d.item.type === "delegation");
    fake.push(frame("act-w", 1, { type: "agent_start" }));
    fake.push(
      frame("act-w", 2, {
        type: "tool_execution_start",
        toolCallId: "k1",
        toolName: "python_repl",
        args: { code: "1" },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(bridge.logic.idle()).toBe(true);
    expect(bridge.logic.state().threads).toMatchObject([
      { method: "thread/resume", params: { threadId: "thr_family" } },
    ]);
  });

  it("a deleted bb thread loses its link record when it is stopped; the Prime session file stays", async () => {
    const claims = new ClaimStore(join(dataDir, "claims"));
    await bridge.request("thread/start", start("thr_deleted"));
    expect(await claims.get("thr_deleted")).toBeDefined();
    bridge.control.deleted = true;
    await bridge.request("thread/stop", {
      threadId: "thr_deleted",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    expect(await claims.get("thr_deleted")).toBeUndefined();
    expect(await claims.session(SESSION)).toBeUndefined();
    expect(existsSync(fake.sessionFile)).toBe(true);
  });

  it("deleting a bb thread removes its link record whether it is idle, unloaded or running, and an archived one keeps it", async () => {
    const claims = new ClaimStore(join(dataDir, "claims"));
    const base = (threadId: string) => ({ threadId, providerThreadId: SESSION });
    await bridge.request("thread/start", start("thr_idle_deleted"));
    bridge.control.live = false;
    await bridge.request("thread/archive", base("thr_idle_deleted"));
    expect(await claims.get("thr_idle_deleted")).toBeDefined();
    bridge.control.deleted = true;
    await bridge.request("thread/archive", base("thr_idle_deleted"));
    expect(await claims.get("thr_idle_deleted")).toBeUndefined();

    bridge.control.deleted = false;
    bridge.control.live = true;
    await bridge.request("thread/start", start("thr_run_deleted"));
    fake.push(frame("act-2", 1, { type: "agent_start" }));
    bridge.control.deleted = true;
    await bridge.request("thread/stop", { ...base("thr_run_deleted"), intent: "interrupt", activeTurnId: null });
    expect(await claims.get("thr_run_deleted")).toBeUndefined();
    expect(existsSync(fake.sessionFile)).toBe(true);
  });

  it("a harness refinement outcome that arrives between turns is a row in a turn of its own, not a warning", async () => {
    await bridge.request("thread/start", start("thr_refined"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(frame("act-1", 2, { type: "agent_end" }));
    await bridge.settled((d) => d.kind === "turn.boundary");
    const before = bridge.outbound.length;
    fake.push(
      frame("act-1", 3, {
        type: "message_start",
        message: {
          role: "custom",
          customType: "refinement_outcome",
          display: true,
          content: "Refinement complete: x",
          details: {
            summary: "s",
            edits: [{ action: "delete", kind: "memory", id: "m", applied: true, before: { title: "T" } }],
          },
        },
      }),
    );
    await bridge.settled((d) => d.kind === "item.close");
    const sent = deltas(bridge.outbound.slice(before));
    expect(sent.map((d) => d.kind)).toEqual(["turn.open", "item.open", "item.close", "turn.boundary"]);
    expect(bridge.invalid).toEqual([]);
    expect(bridge.outbound.slice(before).some((m) => JSON.stringify(m).includes('"Memory updated"'))).toBe(true);
  });

  it("a change of the goal or the cost tells the server once per quiet moment, not once per event", async () => {
    await bridge.request("thread/start", start("thr_facts"));
    bridge.asked.length = 0;
    for (let n = 1; n <= 5; n++)
      fake.push(frame("act-1", n, { type: "goal_update", goal: { active: true, status: "active", tokensUsed: n } }));
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect(bridge.asked.filter((a) => a === "prime changed thr_facts")).toHaveLength(1);
  });

  it("a run ends when the daemon, asked at agent_end, says nothing runs or waits, though no session_action_update follows", async () => {
    fake.noActionUpdate = true;
    await bridge.request("thread/start", start("thr_noupdate"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(frame("act-1", 2, { type: "agent_end" }));
    await bridge.settled((d) => d.kind === "turn.boundary");
    expect(types(fake)).toContain("get_state");
  });

  it("a thread moves to a newer build at its own idle moment: busy while its run lasts, then taken (detached) with the request that attaches it again", async () => {
    await bridge.request("thread/start", start("thr_move1"));
    expect(bridge.logic.threads?.()).toEqual([{ thread: "thr_move1", idle: true }]);
    await bridge.request("turn/start", turn("thr_move1", "creq_aaaaaaaaaw", "work"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "python_repl",
        args: { code: "1" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open" && "key" in d && d.key.providerItemId === "c1");
    expect(bridge.logic.threads?.()).toEqual([{ thread: "thr_move1", idle: false }]);
    expect(await bridge.logic.takeThread?.("thr_move1")).toBeUndefined();
    fake.push(frame("act-1", 3, { type: "tool_execution_end", toolCallId: "c1", result: { content: [] } }));
    fake.push(frame("act-1", 4, { type: "agent_end" }));
    await bridge.until(() => bridge.logic.threads?.()[0]?.idle === true);
    const taken = await bridge.logic.takeThread?.("thr_move1");
    expect(taken).toMatchObject([
      { method: "thread/resume", params: { threadId: "thr_move1", providerThreadId: SESSION } },
    ]);
    expect(bridge.logic.threads?.()).toEqual([]);
    expect(types(fake)).toContain("detach");
    expect(types(fake)).not.toContain("kill");
  });

  it("the worker that applies a harness refinement gets no card and no thread", async () => {
    const worker = {
      id: "r1",
      status: "running",
      activeSessionId: "act-r",
      sessionName: "subagent-you-are-prime-agent-s-refine-continual-harness-ec9a7e49",
      label: "You are Prime Agent's refine worker",
    };
    fake.children = [worker, { ...worker, id: "k1", activeSessionId: "act-k", sessionName: "kid", label: "real work" }];
    fake.roster = [
      { agentId: "act-r", status: "running", summary: { sessionId: "s-r", rlmChildId: "r1" } },
      { agentId: "act-k", status: "running", summary: { sessionId: "s-k", rlmChildId: "k1" } },
    ];
    await bridge.request("thread/start", start("thr_refine"));
    await bridge.settled((d) => d.kind === "item.open" && "item" in d && d.item.type === "delegation");
    const labels = deltas(bridge.outbound)
      .filter((d) => d.kind === "item.open" && "item" in d && d.item.type === "delegation")
      .map((d) => (d as { item: { label: string } }).item.label);
    expect(labels).toEqual(["kid: real work"]);
  });

  it("a subagent whose record says done but whose session is still working stays open in bb until the roster says idle", async () => {
    const child = (status: string) => ({
      id: "w",
      status,
      activeSessionId: "act-w",
      sessionName: "w",
      label: "task w",
    });
    const row = (status: string) => ({ agentId: "act-w", status, summary: { sessionId: "s-w", rlmChildId: "w" } });
    fake.children = [child("running")];
    fake.roster = [row("running")];
    await bridge.request("thread/start", start("thr_wait"));
    await bridge.settled((d) => d.kind === "item.open" && "item" in d && d.item.type === "delegation");
    const delegation = () => deltas(bridge.outbound).filter((d) => "item" in d && d.item.type === "delegation");
    fake.push(frame("act-1", 1, { type: "rlm_child_update", child: child("done") }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(delegation().some((d) => d.kind === "item.close")).toBe(false);
    fake.push({ type: "roster_update", changed: [row("idle")], removed: [], resync: false });
    await bridge.settled((d) => d.kind === "item.close" && "item" in d && d.item.type === "delegation");
  });

  it("a thread bb moved to another directory: a session bb created follows with switch_session, one another client runs stays put with a notice", async () => {
    await bridge.request("thread/start", start("thr_move"));
    await bridge.request("thread/stop", {
      threadId: "thr_move",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.cwd = "/old/dir";
    fake.commands.length = 0;
    await bridge.request("thread/resume", { ...start("thr_move"), providerThreadId: SESSION, cwd: "/new/dir" });
    const switched = fake.commands.find((c) => c.command.type === "switch_session");
    expect(switched!.command).toMatchObject({ sessionPath: fake.sessionFile, cwdOverride: "/new/dir" });

    const marked = start("thr_move_adopted");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    fake.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "x" }] },
    ];
    await bridge.request("thread/start", marked);
    await bridge.request("thread/stop", {
      threadId: "thr_move_adopted",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    fake.commands.length = 0;
    await bridge.request("thread/resume", { ...start("thr_move_adopted"), providerThreadId: SESSION, cwd: "/new/dir" });
    expect(types(fake)).not.toContain("switch_session");
    await bridge.settled((d) => d.kind === "provider.warning" && d.summary.includes("stays in /old/dir"));
  });

  it("an adopted session opened from a folder other than its own warns only when bb moved the thread after it was opened; a pre-flag claim is never switched", async () => {
    const marked = start("thr_stay");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    fake.cwd = "/elsewhere";
    await bridge.request("thread/start", marked);
    const release = {
      threadId: "thr_stay",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    };
    await bridge.request("thread/stop", release);
    const before = bridge.outbound.length;
    await bridge.request("thread/resume", { ...marked, providerThreadId: SESSION });
    expect(JSON.stringify(bridge.outbound.slice(before))).not.toContain("bb moved this thread");
    await bridge.request("thread/stop", release);

    const claims = new ClaimStore(join(dataDir, "claims"));
    const claim = (await claims.get("thr_stay"))!;
    const { adopted: _adopted, directory: _directory, ...legacy } = claim;
    await claims.save({ ...legacy, bbThreadId: "thr_legacy" });
    fake.commands.length = 0;
    const resumed = { ...marked, threadId: "thr_legacy", cwd: "/new/dir" };
    await bridge.request("thread/resume", { ...resumed, providerThreadId: SESSION });
    expect(types(fake)).not.toContain("switch_session");
  });

  it("a thread bb starts again after clearing its context gets a fresh Prime session and the claim moves to it; the old session file stays", async () => {
    await bridge.request("thread/start", start("thr_clear"));
    await bridge.request("thread/stop", {
      threadId: "thr_clear",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    const fresh = join(dataDir, "fresh.jsonl");
    writeFileSync(fresh, "");
    fake.nextCreate = { sessionId: "01a2-fresh-session", sessionFile: fresh };
    const restarted = await bridge.request("thread/start", start("thr_clear"));
    expect(restarted.result).toEqual({ providerThreadId: "01a2-fresh-session", sessionRestorable: true });
    expect(types(fake).filter((t) => t === "create")).toHaveLength(2);
    const claims = new ClaimStore(join(dataDir, "claims"));
    expect(await claims.get("thr_clear")).toMatchObject({
      providerThreadId: "01a2-fresh-session",
      sessionFile: fresh,
      adopted: false,
    });
    expect(existsSync(fake.sessionFile)).toBe(true);
  });

  it("editing a message (a fork of the loaded thread) or clearing the context does not touch a session another client runs, and says so", async () => {
    const marked = start("thr_edit");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    fake.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "x" }] },
    ];
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_edit", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.settled((d) => JSON.stringify(d).includes("creq_baaaaaaaaa"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    fake.commands.length = 0;
    const forked = await bridge.request("thread/fork", {
      ...start("thr_edit"),
      sourceProviderThreadId: SESSION,
      sourceProviderCheckpointId: "c1",
    });
    expect(forked.error).toBeDefined();
    expect(JSON.stringify(forked.error)).toContain("edit/clear here does not change it");
    expect(types(fake)).not.toContain("export_jsonl");
    expect(types(fake)).not.toContain("fork");
    // After a stop (bb stops a thread before clearing its context) bb starts the thread again from scratch.
    await bridge.request("thread/stop", {
      threadId: "thr_edit",
      providerThreadId: SESSION,
      intent: "release",
      activeTurnId: null,
    });
    await bridge.request("thread/start", marked);
    await bridge.settled(
      (d) => d.kind === "provider.warning" && d.summary.includes("edit/clear here does not change it"),
    );
  });

  it("bb's restart-resume message is not sent to a session another client runs; one for a session bb created still is", async () => {
    const resume = "[bb system]\n\nbb restarted while you were working. The restart cut off your turn.";
    const marked = start("thr_restart");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    fake.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "x" }] },
    ];
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_restart", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.settled((d) => JSON.stringify(d).includes("creq_baaaaaaaaa"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    fake.commands.length = 0;
    await bridge.request("turn/start", turn("thr_restart", "creq_aaaaaaaaac", resume));
    expect(types(fake)).not.toContain("prompt");
    await bridge.settled((d) => JSON.stringify(d).includes("did not send it a resume message"));
    await bridge.request("thread/start", start("thr_own"));
    fake.commands.length = 0;
    await bridge.request("turn/start", turn("thr_own", "creq_aaaaaaaaad", resume));
    expect(types(fake)).toContain("prompt");
  });

  it("a prompt that starts another client's turn is a new turn of the user's in bb, not a steer: the run opens only after bb took the prompt", async () => {
    await bridge.request("thread/start", start("thr_idle"));
    const user = frame("act-1", 2, {
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "wake up" }] },
    });
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(user);
    fake.push(frame("act-1", 3, { type: "message_start", message: { role: "assistant", content: [] } }));
    fake.push(
      frame("act-1", 4, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } }),
    );
    await bridge.settled((d) => JSON.stringify(d).includes("hello"));
    expect(bridge.tells.map((t) => [t[1], t[2]])).toEqual([["wake up", "auto"]]);
    const kindsSent = deltas(bridge.outbound)
      .filter((d) => d.kind === "turn.open" || d.kind === "input.accepted" || d.kind === "item.open")
      .map((d) => d.kind);
    expect(kindsSent).toEqual(["turn.open", "input.accepted", "item.open"]);
    expect(types(fake)).not.toContain("prompt");
  });

  it("a prompt typed in another client whose whitespace bb changes is still recognised and never reaches the daemon; a refused tell is not swallowed later", async () => {
    await bridge.request("thread/start", start("thr_echo"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.commands.length = 0;
    bridge.control.collapseWhitespace = true;
    bridge.control.failFirst = true;
    const user = (n: number, text: string) =>
      frame("act-1", n, { type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
    fake.push(user(2, "first\n   line"));
    fake.push(user(3, "second\r\nprompt"));
    await bridge.until(() => bridge.tells.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(types(fake)).not.toContain("prompt");
    expect(types(fake)).not.toContain("steer");
    // bb refused the first tell, so the same text typed in bb afterwards is a fresh prompt for the session.
    await bridge.request("turn/start", turn("thr_echo", "creq_aaaaaaaaaz", "first line"));
    expect(types(fake)).toContain("prompt");
  });

  it("a steer typed in bb during another client's run is sent once and not mirrored again when the daemon reports it back as a user message", async () => {
    await bridge.request("thread/start", start("thr_steer"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    const user = (n: number, text: string) =>
      frame("act-1", n, { type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
    fake.push(user(2, "typed in the TUI"));
    await bridge.until(() => bridge.tells.length === 1);
    const open = deltas(bridge.outbound).find((d) => d.kind === "turn.open") as { providerTurnId: string };
    fake.commands.length = 0;
    await bridge.request(
      "turn/steer",
      turn("thr_steer", "creq_aaaaaaaaaq", "typed in bb", { expectedTurnId: open.providerTurnId }),
    );
    expect(types(fake)).toEqual(["steer"]);
    fake.push(user(3, "typed in bb"));
    fake.push(user(4, "typed in the TUI again"));
    await bridge.until(() => bridge.tells.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(bridge.tells.map((t) => t[1])).toEqual(["typed in the TUI", "typed in the TUI again"]);
  });

  it("a mirrored prompt bb queued (its concurrency limit) and released long after the run ended is answered with an empty finished turn and never reaches the daemon", async () => {
    await bridge.request("thread/start", start("thr_late"));
    bridge.control.hold = true;
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "message_start",
        message: { role: "user", content: [{ type: "text", text: "so what are the subagents doing now?" }] },
      }),
    );
    await bridge.until(() => bridge.held.length === 1);
    fake.push(frame("act-1", 3, { type: "agent_end" }));
    // bb said it queued the prompt, so the run was shown at once; the late release matches by text, not by time.
    await new Promise((resolve) => setTimeout(resolve, 50));
    fake.commands.length = 0;
    const before = bridge.outbound.length;
    bridge.held[0]!();
    await bridge.until(() =>
      bridge.outbound
        .slice(before)
        .some((m) => m.method === "thread/delta" && JSON.stringify(m).includes("input.accepted")),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(types(fake)).not.toContain("prompt");
    expect(types(fake)).not.toContain("steer");
    const kindsAfter = kinds(deltas(bridge.outbound.slice(before), "thr_late"));
    expect(kindsAfter).toEqual(expect.arrayContaining(["turn.open", "input.accepted", "turn.boundary"]));
    expect(bridge.invalid).toEqual([]);
  }, 15_000);

  it("archiving a thread of a session with no claim, or with a claim from before the adopted flag, never kills the session", async () => {
    fake.listed = [{ sessionId: SESSION, activeSessionId: "act-1", attachedClients: 0, activity: "idle" }];
    await bridge.request("thread/archive", { threadId: "thr_unclaimed", providerThreadId: SESSION });
    expect(types(fake)).not.toContain("kill");
  });

  it("a claim from before the adopted flag is derived from the resume variable when its thread is opened again", async () => {
    const claims = new ClaimStore(join(dataDir, "claims"));
    await claims.save({ bbThreadId: "thr_legacy", providerThreadId: SESSION, sessionFile: fake.sessionFile });
    const resumed = start("thr_legacy");
    resumed.options.envVars = { ...resumed.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    await bridge.request("thread/resume", { ...resumed, providerThreadId: SESSION });
    expect((await claims.get("thr_legacy"))?.adopted).toBe(true);
  });

  it("an adopted session keeps its options on attach but applies a picker choice differing from Prime even when it matches the attach options", async () => {
    fake.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "x" }] },
    ];
    const marked = start("thr_adopted2");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    marked.options.model = JSON.stringify(["anthropic", "claude-haiku-4-5"]);
    marked.options.reasoningLevel = "high";
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_adopted2", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.settled((d) => JSON.stringify(d).includes("creq_baaaaaaaaa"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(types(fake)).not.toContain("set_model");
    expect(types(fake)).not.toContain("set_thinking_level");
    fake.commands.length = 0;
    await bridge.request("turn/start", {
      ...turn("thr_adopted2", "creq_aaaaaaaaac", "next"),
      options: { ...options, model: JSON.stringify(["anthropic", "claude-haiku-4-5"]), reasoningLevel: "high" },
    });
    expect(fake.commands.map(({ command }) => command)).toEqual([
      { type: "set_model", activeSessionId: "act-1", provider: "anthropic", modelId: "claude-haiku-4-5" },
      { type: "set_thinking_level", activeSessionId: "act-1", level: "high" },
      expect.objectContaining({ type: "prompt", message: "next" }),
    ]);
  });

  it("an adopted session that is working now shows its settled history before the run in progress, shows only the recent turns with a count of what is left out, and keeps its own model", async () => {
    fake.streaming = true;
    fake.history = [];
    for (let n = 1; n <= 45; n++)
      fake.history.push(
        { role: "user", content: `question ${n}` },
        { role: "assistant", content: [{ type: "text", text: `answer ${n}` }] },
      );
    fake.history.push({ role: "user", content: "the turn in progress" });
    const marked = start("thr_live_open");
    marked.options.envVars = { ...marked.options.envVars, PRIME_RESUME_SESSION_PATH: fake.sessionFile };
    marked.options.model = JSON.stringify(["anthropic", "claude-opus-5-5"]);
    await bridge.request("thread/start", marked);
    await bridge.request("turn/start", turn("thr_live_open", "creq_aaaaaaaaab", "[bb thread opened on Prime session]"));
    await bridge.settled((d) => JSON.stringify(d).includes("answer 45"));
    expect(bridge.tells.map((t) => t[1])).toEqual(Array.from({ length: 40 }, (_, n) => `question ${n + 6}`));
    const shown = JSON.stringify(deltas(bridge.outbound));
    expect(shown).toContain("answer 45");
    expect(shown).toContain("answer 6");
    expect(shown).not.toContain('answer 5"');
    expect(shown).not.toContain("the turn in progress");
    expect(shown).toContain("10 earlier messages of this session are not shown.");
    expect(fake.commands.map((c) => c.command.type)).not.toContain("set_model");
  });

  it("a child's progress note joins the delegation card's summary", async () => {
    await bridge.request("thread/start", start("thr_note"));
    await bridge.request("turn/start", turn("thr_note", "creq_aaaaaaaaab", "spawn"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "rlm_child_update",
        child: { id: "sub-1", activeSessionId: "kid-1", status: "running", label: "worker" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    await commandSeen(fake, "attach");
    await new Promise((resolve) => setTimeout(resolve, 50));
    fake.push(frame("kid-1", 1, { type: "agent_start" }));
    fake.push(frame("kid-1", 2, { type: "rlm_progress_note", message: "step 2 of 5" }));
    await bridge.settled((d) => d.kind === "item.progress");
    expect(deltas(bridge.outbound).at(-1)).toMatchObject({
      kind: "item.progress",
      snapshot: { summary: expect.stringMatching(/step 2 of 5$/) },
    });
  });

  it("opens a stoppable background task for a running shell and pushes no panel state as extension state", async () => {
    fake.shells = [{ id: "a1", pid: 321, command: "sleep 99", startedAt: "2026-12-03T10:00:00Z", status: "running" }];
    await bridge.request("thread/start", start("thr_feed"));
    await bridge.settled((d) => d.kind === "item.open");
    expect(deltas(bridge.outbound).find((d) => d.kind === "item.open")).toMatchObject({
      item: { type: "backgroundTask", familyId: "shell:321", stoppable: true },
    });
    fake.push({ type: "heartbeats_changed" });
    fake.push(
      frame("act-1", 1, {
        type: "goal_update",
        goal: { active: true, status: "active", tokensUsed: 1, timeUsedSeconds: 1, continuationsUsed: 0 },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      deltas(bridge.outbound)
        .filter((d) => d.kind === "extension.state")
        .map((d) => d.extensionKind),
    ).toEqual(["bb/provider-commands"]);
  });

  it.each([true, false])("refreshes a consumed shell at cell close only when tracked (%s)", async (tracked) => {
    const thread = "thr_consume";
    if (tracked)
      fake.shells = [{ id: "a1", pid: 321, command: "sleep 1", startedAt: "2026-12-03T10:00:00Z", status: "running" }];
    await bridge.request("thread/start", start(thread));
    await vi.waitFor(() => expect(fake.shellReads).toBe(1));
    const rows = () => deltas(bridge.outbound, thread);
    if (tracked) await bridge.settled((d) => d.kind === "item.open" && d.item.type === "backgroundTask");
    await bridge.request("turn/start", turn(thread, "creq_aaaaaaaaab", "read the result"));
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.shells = [];
    fake.push(
      frame("act-1", 2, {
        type: "tool_execution_start",
        toolName: "python_repl",
        toolCallId: "read",
        args: { code: "print(h.poll().exit_code)" },
      }),
    );
    fake.push(
      frame("act-1", 3, {
        type: "tool_execution_end",
        toolName: "python_repl",
        toolCallId: "read",
        result: { content: [{ type: "text", text: "0" }], details: { stdout: "0", status: "ok" } },
      }),
    );
    await bridge.settled((d) => d.kind === "item.close" && d.item.type === "tool");
    if (tracked) {
      await bridge.settled((d) => d.kind === "item.close" && d.item.type === "backgroundTask");
      expect(fake.shellReads).toBe(2);
      expect(rows().some((d) => d.kind === "turn.boundary")).toBe(false);
    } else {
      // A later shell-launch cell gives a known read on the same connection. The
      // ordinary cell above must not have issued a read ahead of it.
      fake.push(
        frame("act-1", 4, {
          type: "tool_execution_end",
          toolName: "python_repl",
          toolCallId: "launch",
          result: { content: [], details: { bashCommands: { first: "sleep 1", count: 1, lines: 1 } } },
        }),
      );
      await vi.waitFor(() => expect(fake.shellReads).toBeGreaterThan(1));
      expect(fake.shellReads).toBe(2);
    }
  });

  it("daemon_closing becomes a provider warning on every attached thread", async () => {
    await bridge.request("thread/start", start("thr_close"));
    fake.push({ type: "daemon_closing", reason: "update", update: { version: "1" } });
    await bridge.settled((d) => d.kind === "provider.warning");
    expect(deltas(bridge.outbound).find((d) => d.kind === "provider.warning")).toMatchObject({
      kind: "provider.warning",
    });
  });

  it("!cmd runs as execute_bash, not a prompt, and its output is one command row in its own turn; !! keeps it out of the context", async () => {
    await bridge.request("thread/start", start("thr_sh"));
    fake.commands.length = 0;
    const before = bridge.outbound.length;
    await bridge.request("turn/start", turn("thr_sh", "creq_aaaaaaaaab", "!!echo hi"));
    await commandSeen(fake, "execute_bash");
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "execute_bash", activeSessionId: "act-1", command: "echo hi", excludeFromContext: true },
    ]);
    fake.push(frame("act-1", 1, { type: "bash_start", command: "echo hi", excludeFromContext: true }));
    fake.push(frame("act-1", 2, { type: "bash_output", chunk: "hi\n" }));
    fake.push(frame("act-1", 3, { type: "bash_end", exitCode: 0, cancelled: false, truncated: false }));
    await bridge.settled(() => deltas(bridge.outbound.slice(before)).some((d) => d.kind === "turn.boundary"));
    const shown = deltas(bridge.outbound.slice(before));
    expect(shown.find((d) => d.kind === "item.open")).toMatchObject({ item: { type: "command", command: "echo hi" } });
    expect(shown.find((d) => d.kind === "item.close")).toMatchObject({ status: "completed" });
  });

  it("a running rlm_child_update attaches the child and nests its stream under the delegation card; cancelled closes the card and detaches", async () => {
    await bridge.request("thread/start", start("thr_8"));
    await bridge.request("turn/start", turn("thr_8", "creq_aaaaaaaaab", "spawn"));
    fake.commands.length = 0;
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(
      frame("act-1", 2, {
        type: "rlm_child_update",
        child: { id: "sub-1", activeSessionId: "kid-1", status: "running", label: "worker" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.open");
    const card = { type: "delegation", childRef: "kid-1", label: "worker", background: true };
    expect(deltas(bridge.outbound).at(-1)).toEqual({
      kind: "item.open",
      key: { providerItemId: "sub-1" },
      item: { ...card, summary: "running" },
      presentation: { label: { pending: "worker", completed: "worker" }, icon: { glyph: "UserRound" } },
      providerTurnId: "run:creq_aaaaaaaaab",
    });
    await commandSeen(fake, "attach");
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "attach", activeSessionId: "kid-1", capabilities: ["attach_snapshot", "event_sequence"] },
    ]);

    const before = bridge.outbound.length;
    fake.push(frame("kid-1", 1, { type: "agent_start" }));
    fake.push(
      frame("kid-1", 2, {
        type: "tool_execution_start",
        toolCallId: "k1",
        toolName: "python_repl",
        args: { code: "1" },
      }),
    );
    fake.push(
      frame("kid-1", 3, {
        type: "tool_execution_end",
        toolCallId: "k1",
        toolName: "python_repl",
        result: { content: [{ type: "text", text: "1" }] },
      }),
    );
    await bridge.settled((d) => d.kind === "item.progress");
    const nested = deltas(bridge.outbound.slice(before));
    expect(nested).toEqual([
      { kind: "turn.open", providerTurnId: "sub-1/gen:1", parentRef: "sub-1" },
      expect.objectContaining({
        kind: "item.open",
        key: { providerItemId: "sub-1/k1", parentRef: "sub-1" },
        item: { type: "tool", tool: "python_repl", args: { code: "1" } },
        providerTurnId: "sub-1/gen:1",
      }),
      expect.objectContaining({
        kind: "item.close",
        key: { providerItemId: "sub-1/k1", parentRef: "sub-1" },
        status: "completed",
        providerTurnId: "sub-1/gen:1",
      }),
      {
        kind: "item.progress",
        key: { providerItemId: "sub-1" },
        snapshot: { ...card, summary: expect.stringMatching(/^running \d+s · 1 tool call · last: python_repl$/) },
      },
    ]);

    fake.commands.length = 0;
    fake.push(
      frame("act-1", 3, {
        type: "rlm_child_update",
        child: { id: "sub-1", activeSessionId: "kid-1", status: "cancelled", label: "worker" },
      }),
    );
    await bridge.settled((d) => d.kind === "item.close" && d.key.providerItemId === "sub-1");
    expect(deltas(bridge.outbound).at(-1)).toEqual({
      kind: "item.close",
      key: { providerItemId: "sub-1" },
      item: { ...card, summary: "cancelled" },
      presentation: { label: { pending: "worker", completed: "worker" }, icon: { glyph: "UserRound" } },
      status: "interrupted",
    });
    await commandSeen(fake, "detach");
    expect(fake.commands.map((c) => c.command)).toEqual([{ type: "detach", activeSessionId: "kid-1" }]);
    fake.push(frame("kid-1", 4, { type: "agent_start" }));
    fake.push(frame("act-1", 4, { type: "agent_end", messages: [] }));
    await bridge.settled((d) => d.kind === "turn.boundary");
    expect(deltas(bridge.outbound).filter((d) => d.kind === "turn.open")).toHaveLength(2);
  });

  it("options: plan mode is unsupported_options, a model selector reaches set_model once, and a second request on a busy thread is thread_busy", async () => {
    const plan = await bridge.request("thread/start", {
      ...start("thr_9"),
      options: { ...options, promptMode: "plan" },
    });
    expect(plan.error).toMatchObject({ message: "prime daemon: unsupported_options: plan mode" });
    expect(fake.commands).toEqual([]);

    await bridge.request("thread/start", start("thr_9"));
    fake.commands.length = 0;
    const tuned = { ...options, model: '["anthropic","claude-opus-4-5"]', reasoningLevel: "none", serviceTier: "auto" };
    await bridge.request("turn/start", { ...turn("thr_9", "creq_aaaaaaaaab", "x"), options: tuned });
    expect(fake.commands.map((c) => c.command)).toEqual([
      { type: "set_model", activeSessionId: "act-1", provider: "anthropic", modelId: "claude-opus-4-5" },
      { type: "set_thinking_level", activeSessionId: "act-1", level: "off" },
      { type: "set_service_tier", activeSessionId: "act-1", serviceTier: "auto" },
      expect.objectContaining({ type: "prompt" }),
    ]);
    fake.push(frame("act-1", 1, { type: "agent_start" }));
    fake.push(frame("act-1", 2, { type: "agent_end", messages: [] }));
    await bridge.settled((d) => d.kind === "turn.boundary");
    fake.commands.length = 0;
    await bridge.request("turn/start", { ...turn("thr_9", "creq_aaaaaaaaac", "y"), options: tuned });
    expect(types(fake)).toEqual(["prompt"]);
    expect(
      (
        await bridge.request("turn/start", {
          ...turn("thr_9", "creq_aaaaaaaaad", "z"),
          options: { ...tuned, model: "opus" },
        })
      ).error,
    ).toMatchObject({ message: expect.stringContaining("prime daemon: invalid_model_selector: expected") });

    const first = bridge.send("turn/start", turn("thr_9", "creq_aaaaaaaaae", "a"));
    const second = bridge.send("turn/start", turn("thr_9", "creq_aaaaaaaaaf", "b"));
    expect((await bridge.response(second)).error).toMatchObject({ message: "prime daemon: thread_busy" });
    expect((await bridge.response(first)).result).toEqual({ threadId: "thr_9" });
  });

  it("/compact with instructions is a prompt: the daemon's admission runs it as a session command, the turn follows its agent_start/agent_end", async () => {
    await bridge.request("thread/start", start("thr_10b"));
    fake.commands.length = 0;
    const text = "/compact focus on apples";
    await bridge.request("turn/start", {
      ...turn("thr_10b", "creq_aaaaaaaaac", text),
      input: [
        {
          type: "text",
          text,
          mentions: [
            {
              start: 0,
              end: 8,
              resource: {
                kind: "command",
                trigger: "/",
                name: "compact",
                source: "command",
                origin: "builtin",
                label: "compact",
                argumentHint: null,
              },
            },
          ],
        },
      ],
    });
    expect(types(fake)[0]).toBe("prompt");
    expect(fake.commands[0]!.command).toMatchObject({ type: "prompt", message: text, streamingBehavior: "followUp" });
  });

  it.each([
    ["/goal status", "No active goal."],
    ["/refine", "Harness unchanged \u00b7 no edits applied"],
    ["/autonomous status", "[autonomous-status: off]"],
  ])(
    "%s goes through turn/start as a prompt; the daemon answers inside a turn and the thread's turn closes with a boundary",
    async (text, result) => {
      await bridge.request("thread/start", start("thr_cmd"));
      fake.commands.length = 0;
      const before = bridge.outbound.length;
      await bridge.request("turn/start", turn("thr_cmd", "creq_aaaaaaaaah", text));
      expect(fake.commands[0]!.command).toMatchObject({ type: "prompt", message: text, streamingBehavior: "followUp" });
      fake.push(frame("act-1", 1, { type: "agent_start" }));
      fake.push(
        frame("act-1", 2, {
          type: "message_start",
          message: {
            role: "custom",
            customType: "session_slash_command",
            content: text,
            display: true,
            details: { command: {} },
          },
        }),
      );
      fake.push(
        frame("act-1", 3, {
          type: "message_start",
          message: {
            role: "custom",
            customType: "session_slash_command_result",
            content: result,
            display: true,
            details: { severity: "info" },
          },
        }),
      );
      fake.push(frame("act-1", 4, { type: "agent_end" }));
      await bridge.settled((d) => d.kind === "turn.boundary");
      const sent = deltas(bridge.outbound.slice(before));
      expect(sent.find((d) => d.kind === "item.close")).toMatchObject({
        item: { type: "tool", tool: "session_slash_command_result" },
        resultText: result,
      });
      expect(sent.at(-1)).toMatchObject({ kind: "turn.boundary", status: "completed" });
    },
  );

  it("a standalone /compact is its own turn: the daemon's compact command, no prompt, and the turn closes when it answers", async () => {
    await bridge.request("thread/start", start("thr_10"));
    fake.commands.length = 0;
    const before = bridge.outbound.length;
    const text = "/compact";
    const mention = {
      start: 0,
      end: text.length,
      resource: {
        kind: "command",
        trigger: "/",
        name: "compact",
        source: "command",
        origin: "builtin",
        label: "compact",
        argumentHint: null,
      },
    };
    await bridge.request("turn/start", {
      ...turn("thr_10", "creq_aaaaaaaaab", text),
      input: [{ type: "text", text, mentions: [mention] }],
    });
    await bridge.settled((d) => d.kind === "turn.boundary");
    expect(types(fake)).toEqual(["compact", "get_session_messages"]);
    expect(fake.commands[0]!.command).toEqual({ type: "compact", activeSessionId: "act-1" });
    expect(deltas(bridge.outbound.slice(before))).toEqual([
      { kind: "turn.open", providerTurnId: "run:creq_aaaaaaaaab" },
      { kind: "input.accepted", clientRequestId: "creq_aaaaaaaaab", providerTurnId: "run:creq_aaaaaaaaab" },
      {
        kind: "turn.boundary",
        providerTurnId: "run:creq_aaaaaaaaab",
        status: "completed",
        providerCheckpointId: expect.any(String),
      },
    ]);
  });
  it("a bb skill root that prime already loads itself (its agent dir's skills) is not staged into the session again", async () => {
    const agent = mkdtempSync(join(tmpdir(), "prime-agent-dir-"));
    const own = join(agent, "skills");
    const bbOwn = mkdtempSync(join(tmpdir(), "bb-skills-"));
    for (const dir of [own, bbOwn]) {
      mkdirSync(join(dir, "x"), { recursive: true });
      writeFileSync(join(dir, "x", "SKILL.md"), "# skill");
    }
    vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", agent);
    await bridge.request("skills/configure", {
      roots: [
        { id: "prime", path: own, skills: [{ name: "x", description: "" }] },
        { id: "bb", path: bbOwn, skills: [{ name: "x", description: "" }] },
      ],
    });
    await bridge.request("thread/start", start("thr_roots"));
    const { skills } = fake.commands.find((c) => c.command.type === "create")!.command.config as { skills: string[] };
    expect(skills).toHaveLength(1);
    expect(readFileSync(join(skills[0]!, "x", "SKILL.md"), "utf8")).toBe("# skill");
  });

  it("skills/configure reads bb's skill roots in place for every later create; a root holding a Python skill is left out", async () => {
    const root = join(dataDir, "skill-root");
    mkdirSync(join(root, "browser-automation"), { recursive: true });
    writeFileSync(join(root, "browser-automation", "SKILL.md"), "# skill");
    const python = join(dataDir, "python-root");
    mkdirSync(join(python, "src"), { recursive: true });
    writeFileSync(join(python, "SKILL.md"), "# skill");
    writeFileSync(join(python, "pyproject.toml"), "");
    expect(
      (
        await bridge.request("skills/configure", {
          roots: [
            { id: "bb", path: root, skills: [{ name: "x", description: "" }] },
            { id: "py", path: python, skills: [{ name: "y", description: "" }] },
          ],
        })
      ).result,
    ).toEqual({});
    await Promise.all(["thr_11", "thr_12", "thr_13"].map((id) => bridge.request("thread/start", start(id))));
    for (const command of fake.commands.filter((c) => c.command.type === "create"))
      expect((command.command.config as { skills: string[] }).skills).toEqual([root]);
  });
  it("provider/health names a missing explicit socket (PRIME_AGENT_DAEMON_SOCKET) instead of using another daemon's, and a socket nobody serves answers `unknown` with a start hint within seconds", async () => {
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", join(fake.dir, "nobody-here.sock"));
    const missing = (await bridge.request("provider/health", { providerId: "prime" })).result;
    expect(missing.health).toMatchObject({
      status: "unknown",
      statusMessage: expect.stringContaining("nobody-here.sock"),
    });
    expect(types(fake)).toEqual([]);
  });

  it("provider/health is ready with the hello's version, unauthenticated with the TUI login hint when the catalog is empty, and unsupported_version (thread/start refused) for a daemon outside the supported schema revision", async () => {
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", fake.path);
    const ready = (await bridge.request("provider/health", { providerId: "prime", cwd: "/tmp" })).result;
    expect(ready.health).toEqual({
      status: "ready",
      statusMessage: "prime-agent daemon connected",
      accountEmail: null,
      planLabel: null,
      installedVersion: "0.10.7",
      minimumSupportedVersion: "0.10.7",
      canInstall: false,
      canUpdate: false,
      loginCommand: null,
    });
    expect(types(fake)).toEqual(["list", "create", "get_available_models"]);
    fake.noModels = true;
    const unauthenticated = (await bridge.request("provider/health", { providerId: "prime" })).result;
    expect(unauthenticated.health).toMatchObject({
      status: "unauthenticated",
      statusMessage: expect.stringContaining("/login"),
      loginCommand: "prime-agent",
    });

    daemon.close();
    fake.close();
    fake = await fakeDaemon({ ...HELLO, appVersion: "0.9.0", schemaRevision: 30 });
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", fake.path);
    daemon = new DaemonClient(fake.path);
    bridge = bridgeUnderTest(daemon, dataDir);
    await bridge.request("initialize", {
      protocolVersion: 2,
      client: { name: "bb", version: "1.0.0" },
      grammarVersions: [3, 3],
    });
    const unsupported = (await bridge.request("provider/health", { providerId: "prime" })).result;
    expect(unsupported.health).toMatchObject({
      status: "unsupported_version",
      statusMessage:
        "prime-agent 0.9.0 speaks daemon schema revision 30; this plugin needs revision 31 or newer (prime-agent 0.10.7 or newer)",
      installedVersion: "0.9.0",
      minimumSupportedVersion: "0.10.7",
      canUpdate: true,
    });
    fake.commands.length = 0;
    const refused = await bridge.request("thread/start", start("thr_12"));
    expect(refused.error.message).toContain("unsupported_daemon: prime-agent 0.9.0 speaks daemon schema revision 30");
    expect(types(fake)).toEqual([]);
  });
  it("runs on a newer daemon: one quiet notice per session, unknown events ignored, a missing optional command only turns its feature off", async () => {
    daemon.close();
    fake.close();
    fake = await fakeDaemon({ ...HELLO, appVersion: "0.12.0", schemaRevision: 32 });
    fake.missing.add("get_commands").add("heartbeats_list").add("cron_list");
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", fake.path);
    daemon = new DaemonClient(fake.path);
    bridge = bridgeUnderTest(daemon, dataDir);
    await bridge.request("initialize", {
      protocolVersion: 2,
      client: { name: "bb", version: "1.0.0" },
      grammarVersions: [3, 3],
    });
    const health = (await bridge.request("provider/health", { providerId: "prime" })).result;
    expect(health.health.status).toBe("ready");
    const started = await bridge.request("thread/start", start("thr_new"));
    expect(started.error).toBeUndefined();
    await bridge.until(() => deltas(bridge.outbound).some((d) => d.kind === "provider.warning"));
    fake.push(frame("act-1", 1, { type: "event_from_the_future", anything: 1 }));
    await bridge.request("turn/start", turn("thr_new", "creq_aaaaaaaaaa", "hi"));
    const warnings = deltas(bridge.outbound).filter((d) => d.kind === "provider.warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      summary: "Tested with Prime Agent 0.10.7; you are on 0.12.0. Report anything that looks wrong.",
    });
    expect(daemon.unsupported.has("get_commands")).toBe(true);
    const facts = (await bridge.request("provider/health", { providerId: "prime" })).result;
    expect(facts.health.status).toBe("ready");
  });
  it("refuses with a clear message when a core command is missing", async () => {
    daemon.close();
    fake.close();
    fake = await fakeDaemon({ ...HELLO, appVersion: "0.12.0", schemaRevision: 32 });
    fake.missing.add("prompt");
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", fake.path);
    daemon = new DaemonClient(fake.path);
    bridge = bridgeUnderTest(daemon, dataDir);
    await bridge.request("initialize", {
      protocolVersion: 2,
      client: { name: "bb", version: "1.0.0" },
      grammarVersions: [3, 3],
    });
    await bridge.request("thread/start", start("thr_core"));
    const refused = await bridge.request("turn/start", turn("thr_core", "creq_aaaaaaaaab", "hi"));
    await bridge.until(() => JSON.stringify(bridge.outbound).includes("does not know"));
    expect(JSON.stringify([refused, bridge.outbound])).toContain("does not know the `prompt` command");
    const health = (await bridge.request("provider/health", { providerId: "prime" })).result;
    expect(health.health).toMatchObject({
      status: "unsupported_version",
      statusMessage: expect.stringContaining("`prompt`"),
    });
  });
  it("provider/installation/status reads the version from the hello and the update channel from `prime-agent update --check`; provider/installation/run hands bb `prime-agent update` as an argv, never a shell string", async () => {
    const bin = join(dataDir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "prime-agent"),
      '#!/bin/sh\ntest "$1 $2" = "update --check" || exit 2\nprintf "Platform: darwin-arm64\\nRunning:  0.10.7\\nChannel:  stable\\nLatest:   0.10.9 (https://example.invalid/latest.json)\\nAn update is available — run `prime-agent update` to install it.\\n"\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", bin);
    const status = (await bridge.request("provider/installation/status", { providerId: "prime", checkUpdates: true }))
      .result;
    expect(status).toEqual({
      executableName: "prime-agent",
      executablePath: join(bin, "prime-agent"),
      installed: true,
      installSource: "external",
      currentVersion: "0.10.7",
      latestVersion: "0.10.9",
      minimumSupportedVersion: "0.10.7",
      npmPackageName: null,
      npmGlobalPackageVersion: null,
      installAction: { kind: "update", label: "Update", command: "prime-agent update" },
      needsUpdate: true,
      versionUnsupported: false,
    });
    const unchecked = (
      await bridge.request("provider/installation/status", { providerId: "prime", checkUpdates: false })
    ).result;
    expect(unchecked).toMatchObject({ latestVersion: null, needsUpdate: false, installAction: null });
    const run = (await bridge.request("provider/installation/run", { providerId: "prime", action: "update" })).result;
    expect(run).toEqual({
      available: true,
      command: { command: "prime-agent", args: ["update"], displayCommand: "prime-agent update" },
      verification: { kind: "version_changed", previousVersion: "0.10.7" },
    });
    expect(
      (await bridge.request("provider/installation/run", { providerId: "prime", action: "install" })).result,
    ).toMatchObject({ available: false });
    expect(types(fake)).toEqual([]);
  });
});
