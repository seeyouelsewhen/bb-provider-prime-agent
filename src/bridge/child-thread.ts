// A bb thread bound to an existing Prime subagent session. The session belongs to its parent: it is never created, renamed,
// cancelled or deleted from here, and input reaches the child only once the parent's record for it has settled.
import { z } from "zod";
import { usageBaseline } from "./usage-baseline.js";
import { isRestartResume, RESTART_RESUME_NOTICE } from "./restart-resume.js";
import { recentHistory } from "./recent-history.js";
import { taskText, userText } from "./daemon-events.js";
import type { Server as NetServer } from "node:net";
import type { DynamicTool, PromptInput, ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { bbSocketPath, dropReportedDiffs, serveBb, type BbHandlers, type BbResult } from "./bb-socket.js";
import { bbHandlers, type ToolHost } from "./bb-handlers.js";
import { registerBbSession } from "../bb-session-registry.js";
import type { ThreadRequest } from "./commands.js";
import { debug } from "./debug.js";
import { DaemonClient, DaemonError, log } from "./daemon-client.js";
import { promptParts } from "./prompt-parts.js";
import { stopBackgroundTask } from "./background-task.js";
import { DaemonEventAdapter } from "./daemon-events.js";
import { settleRun } from "./settle-run.js";
import { attachInfo, childList, commandList } from "../daemon-schemas.js";
import { skillsOf, type SkillInfo } from "../skill-meta.js";
import { PrimeEventTranslator } from "../delta-translation.js";
import type { PrimeEvent } from "../events.js";

export const ATTACH_SESSION_ENV = "PRIME_ATTACH_SESSION_ID";
/**
 * bb binds a thread to its provider process only on thread/start|resume, and sends those only with a turn. After a bb or provider restart an
 * idle child thread is not bound, and bb drops what a bridge sends for a thread it does not host. A thread the parent's bridge finds
 * unbound (it drives it) is bound by sending it this hidden message (`bb prime rebind`): bb resumes the thread on this process, and the
 * turn is answered here without reaching the subagent.
 */
export const REBIND_MARKER = "[bb thread re-attached to this Prime subagent]";
/**
 * The child threads this process already hosts (bb started or resumed them, or the hidden message bound them). bb keeps a thread bound for the
 * life of the process, so a thread in this set is never asked for again, not by a later attach, nor by a newer build of the bridge that takes
 * over this process (hence the global, which a module reload does not reset). A stop, archive or delete makes bb forget the thread.
 */
const hosted: Set<string> = ((globalThis as { __primeHostedChildThreads?: Set<string> }).__primeHostedChildThreads ??=
  new Set<string>());
/**
 * The child threads any logic of this process holds. While a newer build runs beside an older one, each has its own `threads`; a thread the
 * older logic still holds (bb opened it, and it is running) must not be driven a second time by the newer logic, which would show every event twice.
 */
const heldThreads: Set<string> = ((globalThis as { __primeHeldChildThreads?: Set<string> }).__primeHeldChildThreads ??=
  new Set<string>());
const isRebind = (text: string): boolean => text.trim() === REBIND_MARKER;
/** What the bridge lends to a child thread: its daemon connection, its two outbound channels and the image dir. */
export interface BridgeInternals {
  daemon: DaemonClient;
  /** The roster says this subagent still owes its parent work. */
  working(childId: string): boolean;
  /** Whether the bb thread is still open and no server move is stopping it: tells the Stop button from archive, delete and server move. */
  isLive(thread: string): Promise<"live" | "gone" | "deleted" | "unknown">;
  imageDir: string;
  /** Asks bb to bind a thread to this process (a hidden message the thread answers by itself). */
  rebind(thread: string): void;
  notify(method: string, params: unknown): void;
  deltas(threadId: string, deltas: ThreadDelta[]): void;
  /** Runs a bb tool for the thread through the server. */
  forwardTool(call: {
    toolName: string;
    arguments: Record<string, unknown>;
    providerThreadId: string;
    threadId: string;
    scope: object;
  }): Promise<BbResult>;
  /** Sets the model (bb's selector string) and thinking level the thread's picker shows. */
  syncThreadModel(thread: string, model: string, level: string | undefined): void;
  /** Follows the daemon's roster (it is followed for the parent session otherwise): a child thread's waiting turn ends when the roster says its subagent is idle. */
  trackRoster(): void;
  /** Ends the tool calls still waiting on `scope` (a thread that goes away). */
  dropToolCalls(scope: object, reason: string): void;
}
/** How long a `bb` call from a subagent waits for bb to bind its thread, which tells it which tools it has. */
export const TOOLS_BIND_MS = 20_000;
/** The kernel's `bb` module in a subagent: its own socket, its calls shown in the subagent's thread. The tools are known once bb has bound the thread. */
interface ChildTools {
  server: NetServer;
  host: ToolHost;
  handlers: BbHandlers;
  bound: boolean;
  /** Settles when bb binds the thread (and so sends its tools). */
  ready: { promise: Promise<void>; resolve(): void };
  asked: boolean;
}
interface ChildThread {
  /** The bridge (of the logic) that holds this thread. */
  bridge: BridgeInternals;
  thread: string;
  activeId: string;
  sessionId: string;
  parent: string;
  childId: string;
  adapter: DaemonEventAdapter;
  translator: PrimeEventTranslator;
  snapshot?: z.infer<typeof attachInfo>["snapshot"];
  /** A turn opened for a subagent that is idle but still owes its parent work (waiting on a background cell, or a wake): bb shows it as running until the parent's record settles. */
  waiting?: string;
  /** The thread has been held open for an owing subagent and the roster has not yet said it settled. */
  parked?: boolean;
  /** Attached by the parent's bridge on its own, not because bb opened the thread. */
  driven?: boolean;
  /** The thread/resume that attaches this thread again (for a newer build of the bridge to replay). */
  launch?: { method: "thread/resume"; params: unknown };
  /** The parent's record of this subagent says running (the daemon's own rule for owing work, which counts background cells the roster does not show). */
  recordRunning?: boolean;
  /** A turn opened for a sent message whose agent_start has not arrived yet. */
  pendingRun?: string;
  tools?: ChildTools;
  /** The model and thinking level bb's picker shows for this thread (what the subagent session runs, or what the user chose there). */
  shown?: { model: string; level?: string };
  /** The model of the session's latest reply (or at attach): the picker follows a CHANGE of it, never the reply itself, so a pick the user made stays. */
  replyModel?: string;
  /** Texts the owner sent from this thread that the daemon has not yet reported back as user messages. */
  sent: string[];
  skillsRead?: Promise<SkillInfo[]>;
  refreshing?: Promise<void>;
  /** A roster change arrived while the record was being read: read it once more. */
  recheckAgain?: (childId: string) => boolean;
  edits: Map<string, number>;
  bbCalls: number;
  unsubscribe(): void;
}
const childState = z
  .object({ sessionId: z.string().min(1), parentSessionId: z.string().min(1), rlmChildId: z.string().min(1) })
  .loose();

const threads = new Map<string, ChildThread>();

/** Handles a request for a child thread; `undefined` when the request belongs to an ordinary thread. */
export function attachChildThread(bridge: BridgeInternals, request: ThreadRequest): Promise<unknown> | undefined {
  const thread = request.params.threadId;
  if (request.method === "thread/start" || request.method === "thread/resume") {
    const marker = request.params.options.envVars?.[ATTACH_SESSION_ENV];
    if (!marker) return undefined;
    // A thread the parent's bridge has been driving is taken over by bb's own attach.
    const driven = threads.get(thread);
    // Its tool server stays up: a call waiting on it is answered once this attach brings the tools.
    const carry = driven?.driven ? driven.tools : undefined;
    if (driven?.driven) {
      driven.tools = undefined;
      void release(bridge, driven);
    } else if (driven) throw new DaemonError("already_attached");
    const tools = request.params.dynamicTools ?? [];
    const attached =
      request.method === "thread/resume"
        ? attach(bridge, thread, request.params.providerThreadId, "resume", tools, carry)
        : attach(bridge, thread, marker, "bind", tools, carry);
    return attached.then((result) => {
      const c = threads.get(thread);
      if (c)
        c.launch = {
          method: "thread/resume",
          params: { ...(request.params as object), providerThreadId: c.sessionId },
        };
      return result;
    });
  }
  const c = threads.get(thread);
  if (!c) return undefined;
  if (request.method === "thread/fork" || request.method === "thread/unarchive" || request.method === "thread/name/set")
    return Promise.resolve({});
  if (request.method === "thread/archive") return release(bridge, c).then(() => (hosted.delete(thread), {}));
  if (request.method === "thread/discard") return discard(bridge, c).finally(() => hosted.delete(thread));
  if (request.params.providerThreadId !== c.sessionId) throw new DaemonError("session_not_attached");
  if (request.method === "thread/backgroundTask/stop")
    return stopBackgroundTask(bridge.daemon, c.activeId, request.params.familyId).then(() => ({}));
  if (request.method === "thread/stop") return stop(bridge, c, request.params);
  if (
    request.method === "turn/steer" &&
    ![c.adapter.activeRun, c.waiting, c.pendingRun].includes(request.params.expectedTurnId)
  )
    throw new DaemonError("stale_turn", "the turn being steered is no longer active");
  const picker =
    "options" in request.params ? (request.params.options as { model?: string; reasoningLevel?: string }) : undefined;
  return turn(bridge, c, request.params.input, request.params.clientRequestId, picker).then(() => ({
    threadId: thread,
  }));
}

/** `bind`: a spawned thread keeps the snapshot for its first turn/start (bb's spawn marker); a resumed thread hydrates at once. */
async function attach(
  bridge: BridgeInternals,
  thread: string,
  selector: string,
  mode: "bind" | "resume" | "drive",
  tools?: DynamicTool[],
  carry?: ChildTools,
): Promise<unknown> {
  const info = attachInfo.parse(
    await bridge.daemon.request({
      type: "attach",
      activeSessionId: selector,
      capabilities: ["attach_snapshot", "event_sequence"],
    }),
  );
  const state = childState.parse(
    await bridge.daemon.request({ type: "get_state", activeSessionId: info.activeSessionId }),
  );
  const c: ChildThread = {
    bridge,
    thread,
    activeId: info.activeSessionId,
    sessionId: state.sessionId,
    parent: state.parentSessionId,
    childId: state.rlmChildId,
    // A steer ends the run and starts the next at once: bb keeps it one turn.
    adapter: Object.assign(new DaemonEventAdapter(), { holdRunEnd: true }),
    translator: new PrimeEventTranslator(undefined, bridge.imageDir),
    edits: new Map(),
    sent: [],
    bbCalls: 0,
    unsubscribe: () => {},
  };
  if (carry) {
    c.tools = carry;
    carry.host = toolHost(bridge, c);
  }
  if (mode === "bind") c.snapshot = info.snapshot;
  const wasHosted = hosted.has(thread);
  if (mode !== "drive") hosted.add(thread);
  const onEvent = bridge.daemon.onSessionEvent((frame) => {
    if (frame.activeSessionId !== c.activeId) return;
    if (c.waiting && frame.event.type === "agent_start") endWaiting(bridge, c);
    emit(bridge, c, dropOwnMessages(c, dropReportedDiffs(c.adapter.apply(frame), c.edits)));
    followReplies(bridge, c);
    if (c.adapter.pendingEnd) void settleEnd(bridge, c, frame.meta.sequence);
    if (c.adapter.activeRun) c.pendingRun = undefined;
    rewait(bridge, c, frame.meta.sequence);
  });
  const onFrame = bridge.daemon.onFrame((frame) => {
    if (frame.type === "session_binding" && frame.previousActiveSessionId === c.activeId)
      c.activeId = String(frame.activeSessionId);
    else if (frame.type === "session_closed" && frame.activeSessionId === c.activeId) emit(bridge, c, interrupt(c));
  });
  c.unsubscribe = () => {
    onEvent();
    onFrame();
    c.tools?.server.close();
    bridge.dropToolCalls(c, "bb thread session closed");
  };
  if (mode === "drive") c.driven = true;
  bridge.daemon.hold(c.activeId);
  threads.set(thread, c);
  peers.add(peer);
  heldThreads.add(thread);
  bridge.trackRoster();
  try {
    await serveChildTools(bridge, c, tools);
  } catch (error) {
    if (!wasHosted) hosted.delete(thread);
    await release(bridge, c).catch(() => {});
    throw error;
  }
  if (info.snapshot.state.model) c.replyModel = selectorOf(info.snapshot.state.model);
  showModel(bridge, c, info.snapshot.state.model ?? undefined, info.snapshot.state.thinkingLevel);
  bridge.notify("thread/identity", { threadId: thread, providerThreadId: c.sessionId, sessionRestorable: false });
  bridge.deltas(thread, [{ kind: "session.reset" }]);
  emit(bridge, c, await usageBaseline(bridge.daemon, c.activeId));
  if (mode === "resume")
    emit(bridge, c, c.adapter.hydrate(info.snapshot.state, `attach:${info.snapshot.lastEventSequence ?? 0}`));
  if (mode === "drive") {
    c.adapter.speaker = "Parent";
    c.adapter.skipUnfinished = info.snapshot.state.isStreaming === true;
    await show(bridge, c, info.snapshot);
    // A thread bb did not open here is not bound to this process: bind it once, so what is shown for it is kept.
    if (!hosted.has(thread)) {
      hosted.add(thread);
      bridge.rebind(thread);
    }
  }
  log(`thread ${thread} attached to subagent ${c.childId} (${c.sessionId}) of ${c.parent}`);
  return { providerThreadId: c.sessionId, sessionRestorable: false };
}

const normalized = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The daemon's report of a message the owner sent from this thread is not shown again. */
function dropOwnMessages(c: ChildThread, events: PrimeEvent[]): PrimeEvent[] {
  return events.filter((e) => {
    if (e.type !== "user.message") return true;
    const own = c.sent.indexOf(normalized(e.text));
    if (own === -1) return true;
    c.sent.splice(own, 1);
    return false;
  });
}

/** A run held at `agent_end` ends when the daemon says nothing is running or queued (see DaemonEventAdapter.pendingEnd). */
async function settleEnd(bridge: BridgeInternals, c: ChildThread, seq: number): Promise<void> {
  const { activeId, adapter } = c;
  await settleRun(
    bridge.daemon,
    activeId,
    adapter,
    () => threads.get(c.thread) === c && c.activeId === activeId,
    () => {
      emit(bridge, c, adapter.flushEnd());
      rewait(bridge, c, seq);
    },
  );
}

/** A run of its own (a wake, a message) ended while the subagent still owes its parent work: the thread goes back to waiting. */
function rewait(bridge: BridgeInternals, c: ChildThread, seq: number): void {
  if (c.adapter.activeRun) return;
  if (!c.parked || c.waiting || c.pendingRun) return releaseSettledDriven();
  // The parent's record is read now: this process may not hold the parent session, and then nothing pushes record changes to it.
  void refreshRecord(bridge, c).then(() => {
    if (c.adapter.activeRun || c.waiting || c.pendingRun || threads.get(c.thread) !== c) return;
    if (c.parked && (c.recordRunning || bridge.working(c.childId))) startWaiting(bridge, c, seq);
    else releaseSettledDriven();
  });
}

/** Reads the record again and ends the waiting turn when it is done; changes that arrive meanwhile share one more read. */
function recheck(c: ChildThread, working: (childId: string) => boolean): void {
  if (c.refreshing) {
    c.recheckAgain = working;
    return;
  }
  void refreshRecord(c.bridge, c).then(() => {
    if (c.waiting && c.parked && !c.recordRunning && !working(c.childId)) endWaiting(c.bridge, c, true);
    else if (c.recheckAgain && c.waiting) {
      const again = c.recheckAgain;
      c.recheckAgain = undefined;
      recheck(c, again);
    }
  });
}

/** What the parent's record says of this subagent, read from the daemon. A thread served by a process that does not hold the parent session is never told when the record changes. */
function refreshRecord(bridge: BridgeInternals, c: ChildThread): Promise<void> {
  c.refreshing ??= bridge.daemon
    .request({ type: "get_rlm_children", activeSessionId: c.parent })
    .then((reply) => {
      const record = childList.parse(reply).children.find((k) => k.id === c.childId);
      if (record) c.recordRunning = record.status === "running";
    })
    .catch(() => {})
    .finally(() => (c.refreshing = undefined));
  return c.refreshing;
}

function startWaiting(bridge: BridgeInternals, c: ChildThread, seq: number): void {
  c.parked = true;
  c.waiting = `waiting:${seq}`;
  emit(bridge, c, [{ type: "run.started", runHandle: c.waiting }]);
}
/** `settled`: the subagent no longer owes work, so the thread stops waiting for good; otherwise a wake's own run replaces the waiting turn for now. */
function endWaiting(bridge: BridgeInternals, c: ChildThread, settled = false): void {
  if (settled) c.parked = false;
  if (!c.waiting) return;
  emit(bridge, c, [{ type: "run.completed", runHandle: c.waiting, status: "completed" }]);
  c.waiting = undefined;
}
/**
 * Record and roster changes reach the logic that has the parent attached, which may be a newer build than the one holding a child thread
 * (a child that is still working stays on its older logic until its own idle edge). Every logic of the process therefore listens: the one
 * that hears a change tells all of them, and each applies it to its own threads through the bridge that holds them.
 */
interface Peer {
  record(childId: string, status: string, working: (childId: string) => boolean): void;
  roster(working: (childId: string) => boolean): void;
}
const peers: Set<Peer> = ((globalThis as { __primeChildPeers?: Set<Peer> }).__primeChildPeers ??= new Set<Peer>());
const peer: Peer = {
  record(childId, status, working) {
    for (const c of threads.values()) {
      if (c.childId !== childId) continue;
      c.recordRunning = status === "running";
      if (!c.recordRunning && !working(childId)) endWaiting(c.bridge, c, true);
    }
    releaseSettledDriven();
  },
  roster(working) {
    for (const c of threads.values()) {
      if (!c.parked) continue;
      if (!c.recordRunning && !working(c.childId)) endWaiting(c.bridge, c, true);
      // Waiting, and the subagent is idle: the record may have settled a moment after the run ended, and a process without the parent is
      // not told. Any roster change (the parent waking or going idle after the subagent reported is one) is the moment to read it again.
      else if (c.waiting && !working(c.childId)) recheck(c, working);
    }
    releaseSettledDriven();
  },
};
peers.add(peer);

/** The parent's record for a subagent changed: a thread held open for a subagent that is only waiting closes when the record says it is no longer running. */
export function childRecordChanged(bridge: BridgeInternals, childId: string, status: string): void {
  for (const peer of peers) peer.record(childId, status, (id) => bridge.working(id));
}

/** The roster changed: a subagent thread held open as waiting closes once its subagent no longer owes work. */
export function childRosterChanged(bridge: BridgeInternals): void {
  for (const peer of peers) peer.roster((id) => bridge.working(id));
}

function emit(bridge: BridgeInternals, c: ChildThread, events: PrimeEvent[]): void {
  bridge.deltas(
    c.thread,
    events.flatMap((e) => c.translator.translate(e)),
  );
}
function interrupt(c: ChildThread): PrimeEvent[] {
  const events = c.adapter.interrupt();
  if (c.waiting) events.push({ type: "run.completed", runHandle: c.waiting, status: "interrupted" });
  c.waiting = undefined;
  if (c.pendingRun) events.push({ type: "run.completed", runHandle: c.pendingRun, status: "interrupted" });
  c.pendingRun = undefined;
  return events;
}

/** What the subagent has done so far, with the tasks it was given as quotes (a message sent to this thread would reach the daemon); a run in progress follows it live, an owing idle subagent shows as waiting. */
async function show(
  bridge: BridgeInternals,
  c: ChildThread,
  snapshot: z.infer<typeof attachInfo>["snapshot"],
): Promise<void> {
  const seq = snapshot.lastEventSequence ?? 0;
  const streaming = snapshot.state.isStreaming === true;
  const { messages } = recentHistory(snapshot.messages ?? [], streaming);
  const segments = c.adapter.segments(messages, `history:${seq}`);
  emit(bridge, c, c.adapter.quoted(segments));
  const record = childList
    .parse(await bridge.daemon.request({ type: "get_rlm_children", activeSessionId: c.parent }))
    .children.find((k) => k.id === c.childId);
  c.recordRunning = record?.status === "running";
  c.parked = c.recordRunning || bridge.working(c.childId);
  if (streaming) {
    const asked = (snapshot.messages ?? []).findLast((m) => m.role === "user" || taskText(m));
    const task = asked ? (asked.role === "user" ? userText(asked) : taskText(asked)) : "";
    if (task && !segments.some((s) => s.prompt === task))
      emit(bridge, c, c.adapter.quoted([{ run: `task:${seq}`, prompt: task, events: [] }]));
    emit(bridge, c, [
      ...c.adapter.hydrate(snapshot.state, `attach:${seq}`),
      ...c.adapter.inFlight(snapshot.messages ?? [], `attach:${seq}`),
    ]);
  } else if (c.parked) startWaiting(bridge, c, seq);
}

/**
 * bb's first turn/start (the spawn marker) binds to the child's work so far and never reaches the daemon.
 * Later turns are the parent's voice, delivered only once the parent's record has settled.
 */
async function turn(
  bridge: BridgeInternals,
  c: ChildThread,
  input: PromptInput[],
  clientRequestId: string,
  picker?: { model?: string; reasoningLevel?: string },
): Promise<void> {
  const snapshot = c.snapshot;
  if (snapshot) {
    c.snapshot = undefined;
    const marker = `marker:${snapshot.lastEventSequence ?? 0}`;
    c.adapter.speaker = "Parent";
    c.adapter.skipUnfinished = snapshot.state.isStreaming === true;
    emit(bridge, c, [{ type: "run.started", runHandle: marker }]);
    bridge.deltas(c.thread, [c.translator.accept(clientRequestId, marker)]);
    emit(bridge, c, [{ type: "run.completed", runHandle: marker, status: "completed" }]);
    await show(bridge, c, snapshot);
    return;
  }
  const { text, images } = await promptParts(input);
  if (!text.trim() && !images.length) throw new DaemonError("empty_input");
  if (isRebind(text)) return answerRebind(bridge, c, clientRequestId);
  if (isRestartResume(input)) return refuse(bridge, c, clientRequestId, RESTART_RESUME_NOTICE);
  await bridge.daemon.request({ type: "attach", activeSessionId: c.activeId, capabilities: ["event_sequence"] });
  await applyPicker(bridge, c, picker);
  // The turn the thread shows while the subagent is idle but owes work ends; the message opens its own.
  if (c.waiting) endWaiting(bridge, c);
  const runHandle = `run:${clientRequestId}`;
  const running = c.adapter.activeRun !== undefined;
  if (!running) c.adapter.expectRun(runHandle);
  // A real user message, as in a top-level thread (a steer into a running session, else a prompt that queues behind work): the subagent sees
  // the owner typing, not an agent message from some client id. The daemon reports it back as a user message, which is not shown again.
  c.sent.push(normalized(text));
  await bridge.daemon
    .request(
      running
        ? { type: "steer", activeSessionId: c.activeId, message: text, images }
        : { type: "prompt", activeSessionId: c.activeId, message: text, images, streamingBehavior: "followUp" },
    )
    .catch((error: unknown) => {
      c.sent.pop();
      throw error;
    });
  if (!running && !c.adapter.activeRun) {
    c.pendingRun = runHandle;
    emit(bridge, c, [{ type: "run.started", runHandle }]);
  }
  bridge.deltas(c.thread, [c.translator.accept(clientRequestId, c.adapter.activeRun ?? runHandle)]);
}

/** The hidden message that binds the thread: accepted by the run in progress, else by a turn of its own that ends at once. Nothing reaches the subagent. */
function answerRebind(bridge: BridgeInternals, c: ChildThread, clientRequestId: string): void {
  const active = c.adapter.activeRun ?? c.waiting;
  const runHandle = active ?? `rebind:${clientRequestId}`;
  if (!active) emit(bridge, c, [{ type: "run.started", runHandle }]);
  bridge.deltas(c.thread, [c.translator.accept(clientRequestId, runHandle)]);
  if (!active) emit(bridge, c, [{ type: "run.completed", runHandle, status: "completed" }]);
}

/** A turn the bridge answers alone, with a notice: accepted, explained, completed. */
function refuse(bridge: BridgeInternals, c: ChildThread, clientRequestId: string, text: string): void {
  const active = c.adapter.activeRun,
    runHandle = active ?? `refused:${clientRequestId}`,
    itemId = `refused:${clientRequestId}`;
  if (!active) emit(bridge, c, [{ type: "run.started", runHandle }]);
  bridge.deltas(c.thread, [c.translator.accept(clientRequestId, runHandle)]);
  emit(bridge, c, [
    { type: "message.open", runHandle, itemId, channel: "text" },
    { type: "message.close", runHandle, itemId, channel: "text", text },
    ...(active ? [] : [{ type: "run.completed", runHandle, status: "completed" } as const]),
  ]);
}

/**
 * The Stop button interrupts the subagent's current turn, as in any Prime thread. bb also stops a thread it archives or deletes, and every
 * thread of a server it moves, with the same request, so the subagent is touched only while the bb thread is still open and no move is
 * under way; archive, delete, restart, reload and server move only let go of it, and never cancel or delete it. bb forgets the thread on
 * the provider after a stop, so the bridge lets go; the next message attaches it again.
 */
async function stop(
  bridge: BridgeInternals,
  c: ChildThread,
  params: { intent: string; activeTurnId: string | null },
): Promise<unknown> {
  const interruptRequested = params.intent === "interrupt";
  const live = interruptRequested ? await bridge.isLive(c.thread) : "gone";
  try {
    if (interruptRequested && live === "live") {
      if (c.adapter.activeRun) {
        const { isCompacting } = z
          .object({ isCompacting: z.boolean().optional() })
          .loose()
          .parse(await bridge.daemon.request({ type: "get_connection_state", activeSessionId: c.activeId }));
        await bridge.daemon.request({ type: isCompacting ? "abort_compaction" : "abort", activeSessionId: c.activeId });
        await bridge.daemon
          .request({ type: "wait_for_idle", activeSessionId: c.activeId, timeoutMs: 5000 })
          .catch(() => {});
        await bridge.daemon.request({ type: "resume_queue", activeSessionId: c.activeId }).catch(() => {});
      }
      bridge.deltas(c.thread, [
        {
          kind: "provider.warning",
          category: "general",
          summary: "bb stopped following this subagent. Send a message to follow it again.",
        },
      ]);
    } else if (interruptRequested && live === "unknown")
      bridge.deltas(c.thread, [
        {
          kind: "provider.warning",
          category: "general",
          summary: "Could not check whether this thread is still open, so the subagent was not stopped.",
        },
      ]);
    return { ok: true };
  } finally {
    await release(bridge, c);
    hosted.delete(c.thread);
  }
}

async function discard(bridge: BridgeInternals, c: ChildThread): Promise<unknown> {
  await release(bridge, c);
  return {};
}

async function release(bridge: BridgeInternals, c: ChildThread): Promise<void> {
  c.unsubscribe();
  threads.delete(c.thread);
  heldThreads.delete(c.thread);
  emit(bridge, c, interrupt(c));
  await bridge.daemon.drop(c.activeId);
}

/** Whether a thread of this subagent is attached now. */
export const hasChildThread = (childId: string): boolean => [...threads.values()].some((c) => c.childId === childId);

/**
 * The parent's bridge shows a working subagent in the bb thread that already exists for it, though bb has not opened that thread:
 * its history, then its runs live, or a waiting turn while it owes work. The thread is let go once the subagent settles.
 */
export async function driveChildThread(bridge: BridgeInternals, thread: string, sessionId: string): Promise<void> {
  if (threads.has(thread) || heldThreads.has(thread)) return;
  await attach(bridge, thread, sessionId, "drive");
}

/** Lets go of the driven threads of subagents that no longer owe work and have no run in progress. */
export function releaseSettledDriven(): void {
  for (const c of threads.values())
    if (c.driven && !c.parked && !c.waiting && !c.adapter.activeRun) void release(c.bridge, c);
}

/** The thread/resume of every child thread bb opened here (driven ones are found again by the parent). */
export function childLaunches(): { method: string; params: unknown }[] {
  return [...threads.values()].flatMap((c) => (c.launch && !c.driven ? [c.launch] : []));
}

/** Lets go of every child thread: detach only. */
export async function releaseChildThreads(bridge: BridgeInternals): Promise<void> {
  peers.delete(peer);
  await Promise.all([...threads.values()].map((c) => release(bridge, c)));
}

/** The child threads bb opened on this logic (the parent's driven ones move with their parent) and whether each can move to a newer build now. */
export function childThreadStates(bridge: BridgeInternals): { thread: string; idle: boolean }[] {
  return [...threads.values()]
    .filter((c) => c.launch && !c.driven)
    .map((c) => ({ thread: c.thread, idle: !childBusy(bridge, c) }));
}

/** What keeps a child thread from moving to a newer build now: a run, a bb call, work the subagent still owes its parent (a background cell), or a background task shown as running. */
function childBusy(bridge: BridgeInternals, c: ChildThread): string | undefined {
  if (c.adapter.activeRun) return `run ${c.adapter.activeRun}`;
  if (c.waiting) return "waiting";
  if (c.pendingRun) return "pending run";
  if (c.parked) return "parked";
  if (c.bbCalls) return "bb call";
  if (c.recordRunning || bridge.working(c.childId)) return "owes work";
  if (c.translator.backgroundOpen) return "background task";
  return undefined;
}

/** Lets one idle child thread go (detach only) and says how to attach it again. */
export async function takeChildThread(
  bridge: BridgeInternals,
  thread: string,
): Promise<{ method: string; params: unknown }[] | undefined> {
  const c = threads.get(thread);
  const held = !c ? "unknown thread" : !c.launch ? "no launch" : c.driven ? "driven" : childBusy(bridge, c);
  debug(`takeChildThread ${thread}: ${held ? `kept (${held})` : "moved"}`);
  if (!c || held) return undefined;
  const launch = c.launch!;
  await release(bridge, c);
  return [launch];
}

/** The parent session moves to a newer logic: its driven subagent threads are let go here, and driven again there. */
export async function releaseDrivenChildren(bridge: BridgeInternals, parentSessionId: string): Promise<void> {
  await Promise.all(
    [...threads.values()].filter((c) => c.driven && c.parent === parentSessionId).map((c) => release(bridge, c)),
  );
}

function toolHost(bridge: BridgeInternals, c: ChildThread): ToolHost {
  return {
    thread: c.thread,
    providerThreadId: c.sessionId,
    adapter: c.adapter,
    edits: c.edits,
    get bbCalls() {
      return c.bbCalls;
    },
    set bbCalls(n: number) {
      c.bbCalls = n;
    },
    push: (task) => bridge.deltas(c.thread, task()),
    emit: (events) => emit(bridge, c, events),
    skills: () => childSkills(bridge, c),
    skillCalled: (cell) => c.translator.noteSkillCall(cell),
  };
}

/**
 * The `bb` module in a subagent's kernel finds its socket by the subagent's session id. With `tools` (bb bound the thread and sent them) the
 * calls are served at once; without (the parent's bridge attached the thread itself) the first `tools` or `call` asks bb to bind it, once,
 * and waits for the tools. A subagent cannot ask the user: it asks its parent.
 */
async function serveChildTools(
  bridge: BridgeInternals,
  c: ChildThread,
  tools: DynamicTool[] | undefined,
): Promise<void> {
  const forward = (call: { toolName: string; arguments: Record<string, unknown> }) =>
    bridge.forwardTool({ ...call, providerThreadId: c.sessionId, threadId: c.thread, scope: c });
  if (c.tools) {
    // Carried over from the driven attach: bb has bound the thread now.
    c.tools.handlers = bbHandlers(c.tools.host, tools ?? [], { forward });
    c.tools.bound = true;
    c.tools.ready.resolve();
    return;
  }
  let resolve!: () => void;
  const ready = { promise: new Promise<void>((r) => (resolve = r)), resolve };
  const host = toolHost(bridge, c);
  const t: ChildTools = {
    server: undefined as unknown as NetServer,
    host,
    handlers: bbHandlers(host, tools ?? [], { forward }),
    bound: tools !== undefined,
    ready,
    asked: false,
  };
  if (t.bound) resolve();
  const bind = async (): Promise<void> => {
    if (t.bound) return;
    if (!t.asked) {
      t.asked = true;
      hosted.add(c.thread);
      bridge.rebind(c.thread);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      t.ready.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("bb has not bound this subagent's thread; try again")),
          TOOLS_BIND_MS,
        );
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const proxy: BbHandlers = {
    get tools() {
      return t.handlers.tools;
    },
    call: async (name, args) => (await bind(), t.handlers.call(name, args)),
    askUser: (...a) => t.handlers.askUser(...a),
    askForm: (...a) => t.handlers.askForm(...a),
    plan: (s) => t.handlers.plan(s),
    notify: (x) => t.handlers.notify(x),
    stream: (x) => t.handlers.stream(x),
    diff: (p, o, n) => t.handlers.diff(p, o, n),
    skills: () => t.handlers.skills(),
    skillCall: (e) => t.handlers.skillCall(e),
  };
  c.tools = t;
  await new Promise<void>((resolve, reject) => {
    t.server = serveBb(bbSocketPath(c.thread), proxy, bind, (endpoint) => {
      try {
        t.server.on("close", registerBbSession(c.sessionId, { socket: endpoint, threadId: c.thread }));
        resolve();
      } catch (error) {
        t.server.close();
        reject(error);
      }
    });
    t.server.once("error", reject);
  });
}

/** Whether a subagent thread the parent's bridge drives is in the middle of a run or a bb call: the parent cannot move then, as the move lets those threads go. */
export function drivenChildrenBusy(parentSessionId: string): boolean {
  return [...threads.values()].some(
    (c) => c.driven && c.parent === parentSessionId && (c.adapter.activeRun || c.pendingRun || c.bbCalls),
  );
}

/** The subagent's skills, read once when its kernel first reports a call (its session has the same skills as any other). */
async function childSkills(bridge: BridgeInternals, c: ChildThread): Promise<SkillInfo[]> {
  if (!c.skillsRead) {
    c.skillsRead = bridge.daemon
      .request({ type: "get_commands", activeSessionId: c.activeId })
      .then((reply) => skillsOf(commandList.parse(reply).commands))
      .catch(() => [])
      .then((skills) => (c.translator.skills = skills));
  }
  return c.skillsRead;
}

/** bb's selector string for a model, as `model/list` gives it. */
const selectorOf = (model: { provider: string; id: string }): string => JSON.stringify([model.provider, model.id]);
const bbLevelOf = (level: string | undefined): string | undefined => (level === "off" ? "none" : level);
const daemonLevelOf = (level: string): string => (level === "none" ? "off" : level);

/** The thread's picker shows what the subagent session really runs: set at attach and whenever its replies come from another model. */
function showModel(
  bridge: BridgeInternals,
  c: ChildThread,
  model: { provider: string; id: string } | undefined,
  level?: string,
): void {
  if (!model) return;
  const next = { model: selectorOf(model), ...(bbLevelOf(level) ? { level: bbLevelOf(level)! } : {}) };
  if (c.shown?.model === next.model && (next.level === undefined || c.shown.level === next.level)) return;
  c.shown = { model: next.model, level: next.level ?? c.shown?.level };
  bridge.syncThreadModel(c.thread, next.model, next.level);
}

/** The session replied from another model than its previous reply (a change in Prime or by the parent): the picker shows it. */
function followReplies(bridge: BridgeInternals, c: ChildThread): void {
  const ref = c.adapter.modelRef;
  if (!ref || selectorOf(ref) === c.replyModel) return;
  c.replyModel = selectorOf(ref);
  showModel(bridge, c, ref);
}

/** A model or level the user picked in the thread's selector applies to the subagent session for this turn. */
async function applyPicker(
  bridge: BridgeInternals,
  c: ChildThread,
  options: { model?: string; reasoningLevel?: string } | undefined,
): Promise<void> {
  if (!options) return;
  const { model, reasoningLevel: level } = options;
  if (model && model !== c.shown?.model) {
    const [provider, modelId] = z.tuple([z.string().min(1), z.string().min(1)]).parse(JSON.parse(model));
    await bridge.daemon.request({ type: "set_model", activeSessionId: c.activeId, provider, modelId });
    c.shown = { model, level: c.shown?.level };
  }
  if (level && level !== c.shown?.level) {
    await bridge.daemon.request({
      type: "set_thinking_level",
      activeSessionId: c.activeId,
      level: daemonLevelOf(level),
    });
    c.shown = { model: c.shown?.model ?? "", level };
  }
}
