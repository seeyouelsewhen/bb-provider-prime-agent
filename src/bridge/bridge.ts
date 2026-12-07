// Portions adapted from bb Codex bridge. MIT; see NOTICE.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import {
  BRIDGE_JSON_RPC_ERRORS,
  createBridgeIo,
  createBridgeLineHandler,
  createPendingToolCallTracker,
  decodeBridgeJsonRpcResponse,
  experimental_commandOutput as commandOutput,
  experimental_defineProviderBridge,
  experimental_installationVerification as installationVerification,
  experimental_readCliVersion as readCliVersion,
  experimental_resolveExecutablePath as resolveExecutablePath,
  isStandaloneBuiltinCompactCommand,
  runBridgeRequest,
  type BridgeToolCallRequest,
  type DynamicTool,
  type ThreadDelta,
  type BridgeExecutionOptions,
  type PromptInput,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { Server as NetServer } from "node:net";
import { debug } from "./debug.js";
import { decodePrimeBridgeRequest, type Request, type ThreadRequest } from "./commands.js";
import { DaemonClient, DaemonError, log, socketCandidates, type Frame, type SessionEvent } from "./daemon-client.js";
import { DaemonEventAdapter, childEvent, isRefineWorker, userText } from "./daemon-events.js";
import { settleRun } from "./settle-run.js";
import { isNativeSkillPath, nativeSkillDirs } from "../native-roots.js";
import { ClaimStore, type PrimeSessionClaim } from "./session-state.js";
import {
  attachInfo,
  childList,
  childSnapshot,
  commandList,
  entryIds,
  modelList,
  sessionInfo,
  sessionList,
  sessionSummary,
  type ChildSnapshot,
  type ModelEntry,
  type SessionInfo,
} from "../daemon-schemas.js";
import { PrimeEventTranslator } from "../delta-translation.js";
import type { PrimeEvent } from "../events.js";
import { bbSocketPath, createInteractionRequester, dropReportedDiffs, serveBb, type BbResult } from "./bb-socket.js";
import { registerBbSession } from "../bb-session-registry.js";
import { bbHandlers, type ToolHost } from "./bb-handlers.js";
import { skillsOf } from "../skill-meta.js";
import { readPrimeSettings } from "../prime-settings.js";
import { primeUsage } from "../usage.js";
import { recentHistory } from "./recent-history.js";
import { usageBaseline } from "./usage-baseline.js";
import { stopIntent } from "./stop-intent.js";
import { isRestartResume, RESTART_RESUME_NOTICE } from "./restart-resume.js";
import { isSliceDelta, SliceChanges } from "./coalesce.js";
import { Projection } from "./projection.js";
import { stopBackgroundTask } from "./background-task.js";
import { promptParts } from "./prompt-parts.js";
import { holdsPythonSkill } from "./skill-roots.js";
import { ownBuildId } from "./build-watch.js";
import { BridgeShim } from "./shim.js";
import { LOGIC_CONTRACT, type BridgeLogic, type LogicFactory, type LogicState } from "./logic-contract.js";
import { userBashCommand } from "../user-bash.js";
import {
  attachChildThread,
  childThreadStates,
  drivenChildrenBusy,
  releaseDrivenChildren,
  takeChildThread,
  childLaunches,
  childRecordChanged,
  childRosterChanged,
  driveChildThread,
  hasChildThread,
  releaseChildThreads,
} from "./child-thread.js";
import { bridgeError, heldBy } from "./errors.js";
import { modelDescription, modelDisplayNames } from "../model-names.js";

type StartRequest = Extract<Request, { method: "thread/start" | "thread/resume" | "thread/fork" }>;
type Snapshot = z.infer<typeof attachInfo>["snapshot"];
interface Applied {
  model?: string;
  level?: string;
  tier?: string;
}
interface Stream {
  activeId: string;
  adapter: DaemonEventAdapter;
  translator: PrimeEventTranslator;
  unsubscribe: () => void;
}
/** A subagent session attached to render its transcript nested under the parent's delegation item. */
interface Child extends Stream {
  delegation: string;
  started: number;
  lastTool?: string;
  /** The subagent's latest `rlm.progress_note`. */
  note?: string;
}
interface Session extends Stream {
  /** bb tool calls (ask_user, plan, ...) in flight for this session. */
  bbCalls: number;
  /** While a run is open: a probe that notices a daemon that stopped answering without closing the socket. */
  claim: PrimeSessionClaim;
  applied: Applied;
  /** A thread opened on an existing session shows that session's transcript at its first turn/start (bb's spawn marker), which never reaches the daemon. */
  history?: Snapshot;
  tools?: NetServer;
  children: Map<string, Child>;
  queue: Promise<void>;
  create: Record<string, unknown>;
  registry: { socket: string; threadId: string };
  unregister: () => void;
  recovering?: Promise<void>;
  edits: Map<string, number>;
  /** Prompts of another client that bb was asked to show as the user's own message; bb sends each back as a turn that must not reach the daemon. */
  echoes: string[];
  /** Steers bb itself sent to the daemon during a run: the daemon reports each one back as a user message, which must not be shown again. */
  steered: string[];
  /** Events of another client's turn that wait for bb to take its prompt as a new turn: bb needs the turn opened after its own request, or it tags the prompt "Steer". */
  buffered?: PrimeEvent[][];
  /** While an adopted session's history is being shown: the live session's events, kept back until it is done. */
  hold?: [PrimeEvent[], boolean][];
  /** The history prompt bb was asked to show, resolved with the request id of the turn bb sends back for it. */
  shown?: { text: string; resolve: (clientRequestId: string) => void };
  /** The thread/resume that attaches this thread again, for a newer build of this bridge to replay. */
  launch?: { method: "thread/resume"; params: unknown };
}
/** What bb would send to attach the thread a start, resume or fork request opened: the same construction fields, resumed. */
function launchAgain(request: StartRequest, providerThreadId: string): { method: "thread/resume"; params: unknown } {
  const {
    input: _input,
    sourceProviderThreadId: _source,
    sourceProviderCheckpointId: _checkpoint,
    ...rest
  } = request.params as Record<string, unknown>;
  return { method: "thread/resume", params: { ...rest, providerThreadId } };
}
type ToolCalls = ReturnType<typeof createPendingToolCallTracker>;
type Interactions = ReturnType<typeof createInteractionRequester>;

/** Prompts compare equal when only their whitespace differs: bb may normalise it on the way back. */
const same = (text: string): string => text.replace(/\s+/g, " ").trim();
const HEALTH_PROBE_MS = 4000;
const HISTORY_TURN_MS = 20_000;
const ADOPTED_REWRITE_NOTICE = "This session is run by another client; edit/clear here does not change it.";
const ATTACH = ["attach_snapshot", "event_sequence"];
/**
 * The daemon this bridge was written against: `daemon_hello.schemaRevision` (pa-types DAEMON_SCHEMA_REVISION) names the
 * command/event shapes. Revision 31 (prime-agent 0.10.7) is the oldest the bridge drives and the newest it was tested with;
 * a newer daemon runs normally (one notice per session), and a command it no longer knows turns that feature off (daemon-client `unsupported`).
 */
export const SUPPORTED_DAEMON = { minRevision: 31, testedRevision: 31, minimumAppVersion: "0.10.7" } as const;
export const EXECUTABLE = "prime-agent";
/** Sign-in happens inside the TUI (`/login`); prime-agent 0.10.7 has no login subcommand. */
const LOGIN_COMMAND = EXECUTABLE;
const UPDATE_ARGS = ["update"] as const;
const health = (
  status: string,
  statusMessage: string,
  installedVersion: string | null = null,
  extra: { loginCommand?: string; canUpdate?: boolean } = {},
) => ({
  supported: true,
  health: {
    status,
    statusMessage,
    accountEmail: null,
    planLabel: null,
    installedVersion,
    minimumSupportedVersion: SUPPORTED_DAEMON.minimumAppVersion,
    canInstall: false,
    canUpdate: extra.canUpdate ?? false,
    loginCommand: extra.loginCommand ?? null,
  },
});
const schemaSupported = (revision: number | null) => revision !== null && revision >= SUPPORTED_DAEMON.minRevision;
const unsupportedDaemon = (appVersion: string | null, revision: number | null) =>
  `prime-agent ${appVersion ?? "(unknown version)"} speaks daemon schema revision ${revision ?? "(none)"}; this plugin needs revision ${SUPPORTED_DAEMON.minRevision} or newer (prime-agent ${SUPPORTED_DAEMON.minimumAppVersion} or newer)`;
const NEWER_DAEMON_NOTICE = (appVersion: string | null) =>
  `Tested with Prime Agent ${SUPPORTED_DAEMON.minimumAppVersion}; you are on ${appVersion ?? "a newer version"}. Report anything that looks wrong.`;
/** `prime-agent update --check` (pa-cli installer_update.rs run_check): a `Latest:` line and a verdict line; `null` when the check could not run. */
export function parseUpdateCheck(output: string | null): { latestVersion: string | null; needsUpdate: boolean } {
  const latestVersion = output?.match(/^Latest:\s+(\S+)/m)?.[1] ?? null;
  return { latestVersion, needsUpdate: /^An update is available/m.test(output ?? "") };
}

/** The daemon's thinking ladder (pa-types thinking_levels.rs), weakest first; bb calls `off` `none` and has no `minimal`. */
const DAEMON_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** The Prime session file a bb thread opens instead of creating a session (the TUI's sessions). */
export const RESUME_SESSION_ENV = "PRIME_RESUME_SESSION_PATH";
export const THINKING_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export const SERVICE_TIERS = ["default", "auto", "flex", "scale", "priority"] as const;
const daemonLevel = (level: string) => (level === "none" ? "off" : level);
const bbLevel = (level: string) => (level === "off" ? "none" : level);
/** Mirrors get_supported_thinking_levels: a model without a thinking surface is `off` only; otherwise every level not mapped to null, where xhigh/max need an explicit mapping. */
const fingerprint = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
function levelsFor(m: ModelEntry): string[] {
  const map = m.thinkingLevelMap;
  if (!m.reasoning && !Object.values(map ?? {}).some((v) => v !== null)) return ["none"];
  const levels = DAEMON_LEVELS.filter(
    (level) =>
      level !== "minimal" && (map?.[level] === undefined ? level !== "xhigh" && level !== "max" : map[level] !== null),
  ).map(bbLevel);
  return levels.length ? levels : ["none"];
}
/** Mirrors supports_service_tier_fields: which tiers the daemon would not clamp back to `default`. */
function tiersFor(m: ModelEntry): string[] {
  if (m.provider === "openrouter" && m.api === "openai-completions") return ["default", "flex", "priority"];
  const responses = m.provider === "openai" && m.api === "openai-responses",
    codex = m.provider === "openai-codex" && m.api === "openai-codex-responses";
  if (!responses && !codex) return ["default"];
  const eligible = ["gpt-5.4", "gpt-5.5", "gpt-5.6", "gpt-6-astra"].includes(m.id) || m.id.startsWith("gpt-5.6-");
  return ["default", "auto", "scale", ...(eligible ? ["priority", ...(responses ? ["flex"] : [])] : [])];
}

function ensureOptions(options: BridgeExecutionOptions): void {
  if (options.promptMode === "plan") throw new DaemonError("unsupported_options", "plan mode");
  if (options.permissionMode !== "full") throw new DaemonError("unsupported_permission_mode");
}
function modelSelector(model: string): [string, string] {
  try {
    return z.tuple([z.string().min(1), z.string().min(1)]).parse(JSON.parse(model));
  } catch {
    throw new DaemonError(
      "invalid_model_selector",
      `expected ["<provider>","<model id>"] (the model picker supplies it), got ${model}`,
    );
  }
}
const commandsOf = (rows: { name: string; description?: string | undefined; argumentHint?: string | undefined }[]) =>
  rows.map((c) => ({
    name: c.name,
    description: c.description ?? "",
    ...(c.argumentHint ? { inputHint: c.argumentHint } : {}),
  }));

/** The session-executed builtins (pa-types slash_commands.rs, `Session` execution): `get_commands` lists only templates and skills, but `prompt` runs these at admission. */
const SESSION_COMMANDS = [
  {
    name: "compact",
    description: "Compact the session context; optional instructions focus the summary",
    argumentHint: "[instructions]",
  },
  { name: "refine", description: "Refine continual harness prompt notes, skills, subagents, and memory" },
  {
    name: "goal",
    description: "Set or view a persistent goal; supports pause, resume, and clear",
    argumentHint: "[objective]",
  },
  {
    name: "autonomous",
    description: "Set or view autonomous mode with an optional budget",
    argumentHint:
      "[status|off|on [--max-continuations <n>] [--max-turns <n>] [--max-tokens <n>] [--timeout-ms <n>] [--gate <command>]]",
  },
];

export class PrimeBridge {
  private sessions = new Map<string, Session>();
  private busy = new Set<string>();
  /** bb calls from a kernel cell that are still waiting for their answer (a tool, a question to the user). */
  /** The requests that set this bridge up, and the one that attached each thread, kept so a newer build can attach the same again. */
  private readonly setup = new Map<string, Request>();
  private initialized = false;
  /** bb's skill roots as bb named them, and where each one was staged. */
  private skills: string[] = [];
  private catalog?: Promise<string>;
  dataDir!: string;
  claims!: ClaimStore;
  /** Where tool-result images land for bb's `imageView` rows. */
  get imageDir(): string {
    return join(this.dataDir, "images");
  }
  constructor(
    readonly daemon: DaemonClient,
    readonly notify: (method: string, params: unknown) => void,
    private toolCalls: ToolCalls,
    private interactions: Interactions,
    private tell: Tell,
    readonly isLive: ThreadIsLive,
    /** How the bridge asks the plugin server for something (`bb prime ...`). */
    private bb: (args: string[]) => Promise<unknown> = (args) => runBb(args, "", SHOW_TIMEOUT_MS),
  ) {
    daemon.onClose(() => {
      this.catalog = undefined;
      for (const s of this.sessions.values()) this.lost(s);
    });
    daemon.onReconnect(() => {
      for (const s of this.sessions.values()) void this.recover(s);
    });
    daemon.onFrame((frame) => this.onDaemonFrame(frame));
    this.feed = new Projection<Session>(
      daemon,
      () => this.sessions.values(),
      (s, events) => this.emit(s, s, events),
      () => {
        childRosterChanged(this);
        for (const s of this.sessions.values()) {
          this.factsChanged(s.claim.bbThreadId);
          void this.driveChildren(s);
        }
      },
    );
  }
  working(childId: string): boolean {
    return this.feed.working(childId);
  }

  /** A thread's panel facts changed in the daemon (goal, cost, heartbeats, harness): `bb prime changed` makes the server refresh the reads that show them. One call per quiet moment, so a busy run is not a stream of processes. */
  private readonly factsPending = new Map<string, ReturnType<typeof setTimeout>>();
  private factsChanged(thread: string): void {
    if (this.factsPending.has(thread)) return;
    const timer = setTimeout(() => {
      this.factsPending.delete(thread);
      void this.bb(["prime", "changed", thread]).catch(() => undefined);
    }, FACTS_DEBOUNCE_MS);
    timer.unref();
    this.factsPending.set(thread, timer);
  }

  forwardTool(call: Parameters<ToolCalls["forwardToolCall"]>[0]): Promise<BbResult> {
    return this.toolCalls.forwardToolCall(call);
  }
  dropToolCalls(scope: object, reason: string): void {
    this.toolCalls.resolvePendingToolCalls(scope as Session, reason);
  }

  /** `bb thread update --model`: the picker of a subagent's thread shows the model its session runs. */
  syncThreadModel(thread: string, model: string, level: string | undefined): void {
    void this.bb(["thread", "update", thread, "--model", model, ...(level ? ["--reasoning-level", level] : [])]).catch(
      (error: unknown) =>
        log(`could not set the model of ${thread}: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  trackRoster(): void {
    this.feed.track();
  }

  /** `bb prime rebind`: bb binds the thread to this process with a hidden message, which the child thread answers by itself. */
  rebind(thread: string): void {
    void this.bb(["prime", "rebind", thread]).catch((error: unknown) =>
      log(`could not bind child thread ${thread}: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  private readonly childThreads = new Map<string, string>();
  /** Subagents whose bb thread was looked for and not found: bb starts a thread the server spawns by itself, so a miss is not retried (each look is a CLI process). Cleared when the parent attaches again. */
  private readonly childThreadMisses = new Set<string>();
  private readonly driving = new Set<string>();
  /** Every working subagent of an attached session shows in its bb child thread, whether or not bb has opened that thread. */
  private async driveChildren(s: Session): Promise<void> {
    for (const { child, sessionId } of this.feed.owing(s)) {
      if (hasChildThread(child.id) || this.driving.has(child.id)) continue;
      this.driving.add(child.id);
      try {
        const thread = await this.childThread(s, child);
        if (thread && !hasChildThread(child.id)) await driveChildThread(this, thread, sessionId);
      } catch (error) {
        log(`could not show subagent ${child.id}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.driving.delete(child.id);
      }
    }
  }
  /** The bb thread of a subagent: titled with the subagent's name. */
  private async childThread(s: Session, child: ChildSnapshot): Promise<string | undefined> {
    const known = this.childThreads.get(child.id);
    if (known) return known;
    if (!child.sessionName || this.childThreadMisses.has(child.id)) return undefined;
    const listed = JSON.parse(
      await runBb(
        ["thread", "list", "--parent-thread", s.claim.bbThreadId, "--json", "--limit", "200"],
        "",
        SHOW_TIMEOUT_MS,
      ),
    ) as { id: string; title: string | null; status?: string }[];
    const found = listed.find((t) => t.title === child.sessionName);
    if (found) this.childThreads.set(child.id, found.id);
    else this.childThreadMisses.add(child.id);
    return found?.id;
  }
  private readonly feed: Projection<Session>;
  private readonly slices = new SliceChanges();

  private async settleEnd(s: Session, stream: Stream): Promise<void> {
    const { adapter, activeId } = stream;
    await settleRun(
      this.daemon,
      activeId,
      adapter,
      () =>
        this.sessions.get(s.claim.bbThreadId) === s &&
        (stream === s || s.children.get(activeId) === stream) &&
        stream.activeId === activeId,
      () => this.emit(s, stream, adapter.flushEnd()),
    );
  }

  /** A worker replacement rebinds the session; a closed worker loses it (and a closed child's card). */
  private onDaemonFrame(frame: Frame): void {
    if (frame.type === "daemon_closing") {
      for (const s of this.sessions.values())
        this.emit(s, s, [
          {
            type: "daemon.closing",
            reason: typeof frame.reason === "string" ? frame.reason : "",
            update: frame.update != null,
          },
        ]);
      return;
    }
    if (frame.type === "heartbeats_changed")
      for (const s of this.sessions.values()) this.factsChanged(s.claim.bbThreadId);
    if (frame.type !== "session_closed" && frame.type !== "session_binding") return;
    const id = String(frame.type === "session_closed" ? frame.activeSessionId : frame.previousActiveSessionId);
    for (const s of this.sessions.values()) {
      const child = s.children.get(id);
      if (child) {
        if (frame.type === "session_closed") void this.detachChild(s, child);
        continue;
      }
      if (s.activeId !== id) continue;
      if (frame.type === "session_binding") {
        s.activeId = String(frame.activeSessionId);
        void this.recover(s);
        continue;
      }
      this.lost(s, false);
      // shutdown/update close every session before the daemon exits; the reconnect revives them.
      if (frame.reason !== "shutdown" && frame.reason !== "update") void this.recover(s);
    }
  }
  /** The worker behind the session is gone: close its open run and child cards. */
  private lost(s: Session, daemonGone = true): void {
    if (daemonGone && s.adapter.activeRun)
      this.deltas(s.claim.bbThreadId, [
        {
          kind: "provider.warning",
          category: "general",
          summary: "The Prime daemon stopped answering; the run was interrupted",
          details: "Start prime-agent again; this thread continues on its session file.",
        },
      ]);
    // No checkpoint lookup: it is a daemon request, and a request waits for the reconnect, which would hold the boundary back.
    this.emit(s, s, s.adapter.interrupt(), !daemonGone);
    for (const child of s.children.values()) void this.detachChild(s, child);
  }
  /** Revive the session on its file (a live worker is reused) and re-attach under the current activeSessionId. */
  private recover(s: Session): Promise<void> {
    return (s.recovering ??= (async () => {
      try {
        const info = sessionInfo.parse(await this.daemon.request({ ...s.create, sessionPath: s.claim.sessionFile }));
        if (info.sessionId !== s.claim.providerThreadId) throw new DaemonError("identity_mismatch");
        s.activeId = info.activeSessionId;
        const attached = attachInfo.parse(
          await this.daemon.request({ type: "attach", activeSessionId: s.activeId, capabilities: ATTACH }),
        );
        s.applied = {};
        this.emit(
          s,
          s,
          s.adapter.hydrate(attached.snapshot.state, `attach:${attached.snapshot.lastEventSequence ?? 0}`, true),
        );
        log(`thread ${s.claim.bbThreadId} recovered on session ${s.activeId}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`thread ${s.claim.bbThreadId} recovery failed: ${message}`);
        this.notify("provider/recovery", {
          threadId: s.claim.bbThreadId,
          kind: "restartRecommended",
          message: `prime session recovery failed: ${message}`,
          retryable: true,
        });
      } finally {
        s.recovering = undefined;
      }
    })());
  }
  /** A state slice leaves only when its value changed (src/bridge/coalesce.ts); everything else leaves at once. */
  deltas(threadId: string, deltas: ThreadDelta[]): void {
    const send = deltas.filter((d) => !isSliceDelta(d) || this.slices.changed(threadId, d));
    if (send.length) this.notify("thread/delta", { threadId, deltas: send });
  }
  private session(thread: string, handle: string): Session {
    const s = this.sessions.get(thread);
    if (!s || s.claim.providerThreadId !== handle) throw new DaemonError("session_not_attached");
    return s;
  }

  async request(request: Request): Promise<unknown> {
    const result = await this.dispatch(request);
    if (request.method === "initialize" || request.method === "skills/configure")
      this.setup.set(request.method, request);
    return result;
  }

  private async dispatch(request: Request): Promise<unknown> {
    if (request.method === "initialize") {
      if (
        request.params.protocolVersion !== 2 ||
        request.params.grammarVersions[0] > 3 ||
        request.params.grammarVersions[1] < 3
      )
        throw new DaemonError("unsupported_protocol");
      await this.daemon.connect().catch(() => {});
      this.initialized = true;
      return {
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
      };
    }
    if (!this.initialized) throw new DaemonError("not_initialized");
    if (request.method === "skills/configure") {
      const roots = request.params.roots.map((root) => root.path);
      this.skills = roots.filter((root) => {
        if (!holdsPythonSkill(root)) return true;
        log(`skill root ${root} holds a Python skill and is not passed to prime`);
        return false;
      });
      return {};
    }
    if (request.method === "commands/list")
      return { commands: await this.commands(await this.catalogSession(request.params.cwd)) };
    if (request.method === "provider/health") {
      const [configured] = socketCandidates();
      if (!socketCandidates().some((p) => existsSync(p)))
        return process.env.PRIME_AGENT_DAEMON_SOCKET
          ? health(
              "unknown",
              `no prime-agent daemon socket at ${configured} (PRIME_AGENT_DAEMON_SOCKET); start that daemon`,
            )
          : (await resolveExecutablePath(EXECUTABLE)) !== null
            ? health(
                "unknown",
                "prime-agent daemon is not running; start Prime Agent once with `prime-agent` (and /login)",
              )
            : health("not_installed", "prime-agent is not installed");
      try {
        // `request` waits for a reconnect that never ends while the daemon is down, so the whole probe is bounded here.
        await Promise.race([
          this.daemon.request({ type: "list" }, { timeoutMs: HEALTH_PROBE_MS }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new DaemonError("timeout", "health probe")), HEALTH_PROBE_MS).unref(),
          ),
        ]);
      } catch (e) {
        const timedOut = e instanceof DaemonError && e.code === "timeout";
        return health(
          "unknown",
          timedOut
            ? "the prime-agent daemon does not answer (a stale socket, or it is busy); start Prime Agent once with `prime-agent` (and /login)"
            : `prime-agent daemon unavailable: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const { appVersion, schemaRevision } = this.daemon;
      if (!schemaSupported(schemaRevision))
        return health("unsupported_version", unsupportedDaemon(appVersion, schemaRevision), appVersion, {
          canUpdate: true,
        });
      const missing = this.daemon.missingCore();
      if (missing.length)
        return health(
          "unsupported_version",
          `prime-agent ${appVersion ?? "(unknown version)"} does not know ${missing.map((c) => `\`${c}\``).join(", ")}, which this plugin needs`,
          appVersion,
          { canUpdate: true },
        );
      // The daemon has no auth-state command; an empty model catalog is what "no provider signed in" looks like.
      const { models } = modelList.parse(
        await this.daemon.request({
          type: "get_available_models",
          activeSessionId: await this.catalogSession(request.params.cwd ?? process.cwd()),
        }),
      );
      if (!models.length)
        return health(
          "unauthenticated",
          "no model provider is signed in; run `prime-agent` and type /login",
          appVersion,
          { loginCommand: LOGIN_COMMAND },
        );
      return health("ready", "prime-agent daemon connected", appVersion);
    }
    if (request.method === "provider/usage") return { supported: true, usage: await primeUsage() };
    if (request.method === "provider/installation/status") return this.installationStatus(request.params.checkUpdates);
    if (request.method === "provider/installation/run") {
      if (request.params.action !== "update")
        return {
          available: false,
          message:
            process.platform === "win32"
              ? "Install prime-agent in PowerShell: irm https://app.primeintellect.ai/prime-agent/install.ps1 | iex"
              : "Install prime-agent with its installer: https://app.primeintellect.ai/prime-agent/install.sh",
        };
      const status = await this.installationStatus(false);
      return {
        available: true,
        command: {
          command: EXECUTABLE,
          args: [...UPDATE_ARGS],
          displayCommand: `${EXECUTABLE} ${UPDATE_ARGS.join(" ")}`,
        },
        verification: installationVerification(status, "update"),
      };
    }
    if (request.method === "model/list") {
      const activeId = await this.catalogSession(request.params.cwd ?? process.cwd());
      if (this.daemon.serverCapabilities.has("model_catalog") && !this.daemon.unsupported.has("get_model_catalog")) {
        void this.daemon.request({ type: "get_model_catalog", activeSessionId: activeId }).catch((error) => {
          log(`catalog refresh trigger failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      const { models } = modelList.parse(
        await this.daemon.request({ type: "get_available_models", activeSessionId: activeId }),
      );
      const current = sessionSummary.parse(
        await this.daemon.request({ type: "get_state", activeSessionId: activeId }),
      ).model;
      const defaultModel =
        (current && models.find((m) => m.provider === current.provider && m.id === current.id)) ?? models[0];
      const names = modelDisplayNames(models);
      return {
        models: models.map((m, index) => {
          const efforts = levelsFor(m);
          const key = JSON.stringify([m.provider, m.id]);
          return {
            id: key,
            model: key,
            displayName: names[index] ?? m.name,
            routeProviderId: m.provider,
            description: modelDescription(m),
            reasoningDiscovery: "known",
            supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
              reasoningEffort,
              description: reasoningEffort === "none" ? "No extended thinking" : `Thinking: ${reasoningEffort}`,
            })),
            defaultReasoningEffort: efforts.includes("medium") ? "medium" : efforts[0]!,
            supportedServiceTiers: tiersFor(m).map((id) => ({ id })),
            isDefault: m === defaultModel,
          };
        }),
        selectedOnlyModels: [],
      };
    }
    const thread = request.params.threadId;
    if (this.busy.has(thread)) throw new DaemonError("thread_busy");
    this.busy.add(thread);
    try {
      return await this.threadRequest(request);
    } finally {
      this.busy.delete(thread);
    }
  }

  /** The installed prime-agent: version from the connected daemon's hello (else the CLI), the update channel's latest from `prime-agent update --check`. */
  private async installationStatus(checkUpdates: boolean) {
    const executablePath = await resolveExecutablePath(EXECUTABLE);
    const currentVersion = executablePath ? (this.daemon.appVersion ?? (await readCliVersion(EXECUTABLE))) : null;
    const check =
      executablePath && checkUpdates
        ? parseUpdateCheck(await commandOutput(EXECUTABLE, [...UPDATE_ARGS, "--check"]))
        : { latestVersion: null, needsUpdate: false };
    return {
      executableName: EXECUTABLE,
      executablePath,
      installed: executablePath !== null,
      installSource: executablePath ? "external" : "notInstalled",
      currentVersion,
      latestVersion: check.latestVersion,
      minimumSupportedVersion: SUPPORTED_DAEMON.minimumAppVersion,
      npmPackageName: null,
      npmGlobalPackageVersion: null,
      installAction: check.needsUpdate
        ? { kind: "update", label: "Update", command: `${EXECUTABLE} ${UPDATE_ARGS.join(" ")}` }
        : null,
      needsUpdate: check.needsUpdate,
      versionUnsupported: this.daemon.appVersion !== null && !schemaSupported(this.daemon.schemaRevision),
    };
  }

  /** bb's skill roots for a session in `cwd`, read in place, without the trees prime already loads itself (bb lists those as native roots and would otherwise show each skill twice). */
  private skillsFor(cwd: string): string[] {
    const where = { home: homedir(), env: process.env };
    const native = nativeSkillDirs(where, cwd);
    return this.skills.filter((root) => !isNativeSkillPath(root, native));
  }

  /** Session-plane catalog reads (models, commands) need a worker: an in-memory one owned by this connection, created once per daemon connection. */
  private catalogSession(cwd: string): Promise<string> {
    return (this.catalog ??= this.daemon
      .request({ type: "create", noSession: true, lifecycle: "client_owned", config: { cwd } })
      .then(
        (data) => sessionSummary.parse(data).activeSessionId,
        (error) => {
          this.catalog = undefined;
          throw error;
        },
      ));
  }

  /** The daemon's slash commands for a session: the session builtins, prompt templates and `skill:<name>` expansions, which `prompt` expands at admission. */
  private async commandRows(activeSessionId: string) {
    const { commands } = await this.daemon.request({ type: "get_commands", activeSessionId }).then(
      (reply) => commandList.parse(reply),
      () => ({ commands: [] }),
    );
    return [...SESSION_COMMANDS.map((c): (typeof commands)[number] => c), ...commands];
  }
  private async commands(activeSessionId: string) {
    return commandsOf(await this.commandRows(activeSessionId));
  }

  private async applyOptions(s: Session, options: BridgeExecutionOptions): Promise<void> {
    const { model, reasoningLevel: level, serviceTier: tier } = options;
    if (model && model !== s.applied.model) {
      const [provider, modelId] = modelSelector(model);
      await this.daemon.request({ type: "set_model", activeSessionId: s.activeId, provider, modelId });
      s.applied.model = model;
    }
    if (level && level !== s.applied.level) {
      await this.daemon.request({ type: "set_thinking_level", activeSessionId: s.activeId, level: daemonLevel(level) });
      s.applied.level = level;
    }
    if (tier && tier !== s.applied.tier) {
      await this.daemon.request({ type: "set_service_tier", activeSessionId: s.activeId, serviceTier: tier });
      s.applied.tier = tier;
    }
  }

  private async threadRequest(request: ThreadRequest): Promise<unknown> {
    const child = attachChildThread(this, request);
    if (child) return child;
    const thread = request.params.threadId;
    await this.sessions.get(thread)?.recovering;
    if (request.method === "thread/start" || request.method === "thread/resume" || request.method === "thread/fork") {
      const p = request.params;
      ensureOptions(p.options);
      const hello = await this.daemon.hello();
      if (!schemaSupported(hello.schemaRevision))
        throw new DaemonError("unsupported_daemon", unsupportedDaemon(hello.appVersion, hello.schemaRevision));
      const attached = this.sessions.get(thread);
      // A fork of a loaded thread (bb's edit-message rewind) replaces its session.
      if (attached) {
        if (request.method !== "thread/fork") throw new DaemonError("already_attached");
        // Editing an earlier message rewinds by forking the session: that cannot change a session another client runs, and must not pretend to.
        if (attached.claim.adopted) throw new DaemonError("adopted_session", ADOPTED_REWRITE_NOTICE);
        await this.release(attached);
      }
      const tools = p.dynamicTools ?? [];
      const existing = await this.claims.get(thread);
      const fresh = request.method === "thread/start" && !existing;
      let opened: Session | undefined;
      try {
        const { s, snapshot } = await this.openSession(request, tools);
        opened = s;
        await this.serveTools(s, tools);
        await this.hydrateSession(s, p.options, snapshot);
        // bb starts a fresh provider thread for a thread whose context was cleared; a session another client runs keeps its history.
        if (request.method === "thread/start" && existing?.adopted)
          this.deltas(thread, [{ kind: "provider.warning", category: "general", summary: ADOPTED_REWRITE_NOTICE }]);
        s.launch = launchAgain(request, s.claim.providerThreadId);
        return { providerThreadId: s.claim.providerThreadId, sessionRestorable: true };
      } catch (error) {
        if (opened) await this.release(opened);
        // A failed fresh start or fork must not leave the session it created.
        const claim = fresh || request.method === "thread/fork" ? await this.claims.get(thread) : undefined;
        if (claim && (fresh || claim.providerThreadId !== existing?.providerThreadId)) {
          await this.daemon.request({ type: "kill", activeSessionId: claim.providerThreadId }).catch(() => {});
          if (existing) await this.claims.save(existing);
          else await this.claims.delete(thread);
        }
        throw error;
      }
    }
    if (request.method === "thread/unarchive") return {};
    if (request.method === "thread/archive" || request.method === "thread/discard") {
      const attached = this.sessions.get(thread);
      if (attached) await this.release(attached);
      // An archived thread lets its live worker go (the session file stays); a discarded staging thread's forked session goes with its claim.
      // Only a session the claim says bb created is let go: with no claim, or one from before the flag, it may belong to the TUI.
      if ((attached?.claim ?? (await this.claims.get(thread)))?.adopted === false)
        await this.unload(request.params.providerThreadId);
      if (request.method === "thread/discard" || (await this.isLive(thread)) === "deleted")
        await this.claims.delete(thread);
      return {};
    }
    const s = this.session(thread, request.params.providerThreadId);
    if (request.method === "thread/name/set") {
      if (s.claim.adopted) return {};
      // Daemon session names are unique per parent; bb titles are not.
      const rename = (name: string) => this.daemon.request({ type: "rename", activeSessionId: s.activeId, name });
      s.adapter.noteRename(request.params.title);
      await rename(request.params.title).catch(() =>
        rename(`${request.params.title} (${s.claim.providerThreadId.slice(0, 8)})`),
      );
      return {};
    }
    if (request.method === "thread/backgroundTask/stop") {
      await stopBackgroundTask(this.daemon, s.activeId, request.params.familyId);
      return {};
    }
    if (request.method === "thread/stop") {
      // bb marks a thread archived or deleted before it stops it, and the stop looks the same to the provider. A session another client runs is therefore aborted only for a thread that is still live (the Stop button); for an archived or deleted thread bb's turn ends and the session goes on. Either way bb forgets the thread on the provider after a stop (agent-runtime `forgetThreadRuntimeStateForProviderState`: events for it are dropped from then on), so the bridge lets go of the session.
      const stop = request.params.intent === "interrupt";
      const bbSays = await this.isLive(thread);
      const live = stop && !s.claim.adopted ? "live" : bbSays;
      try {
        const run = s.adapter.activeRun;
        if (stop && run && request.params.activeTurnId !== null) {
          if (request.params.activeTurnId !== run)
            throw new DaemonError("stale_turn", "the turn being interrupted is no longer active");
          if (live === "live") {
            const { isCompacting } = z
              .object({ isCompacting: z.boolean().optional() })
              .loose()
              .parse(await this.daemon.request({ type: "get_connection_state", activeSessionId: s.activeId }));
            await this.daemon.request({
              type: isCompacting ? "abort_compaction" : "abort",
              activeSessionId: s.activeId,
            });
            await this.daemon
              .request({ type: "wait_for_idle", activeSessionId: s.activeId, timeoutMs: 5000 })
              .catch(() => {});
            await this.daemon.request({ type: "resume_queue", activeSessionId: s.activeId }).catch(() => {});
          } else if (live === "unknown")
            this.deltas(s.claim.bbThreadId, [
              {
                kind: "provider.warning",
                category: "general",
                summary:
                  "Could not check whether this thread is still open, so the session was not stopped. Stop it in the TUI.",
              },
            ]);
          this.emit(s, s, s.adapter.interrupt());
          await s.queue;
          if (s.claim.adopted && live === "live")
            this.deltas(s.claim.bbThreadId, [
              {
                kind: "provider.warning",
                category: "general",
                summary: "bb stopped following this session. Send a message to follow it again.",
              },
            ]);
        }
        return { ok: true };
      } finally {
        await this.release(s);
        // bb deleted the thread: its link record goes (the Prime session and its file stay).
        if (bbSays === "deleted") await this.claims.delete(thread);
      }
    }
    if (s.history && request.method === "turn/start") {
      const snapshot = s.history;
      s.history = undefined;
      void this.playHistory(s, request.params.clientRequestId, snapshot);
      return { threadId: thread };
    }
    if (s.claim.adopted && isRestartResume(request.params.input)) {
      // bb's own "restarted, continue" message is for threads bb runs: it must not become a prompt of a session another client runs.
      const run = `restart:${request.params.clientRequestId}`;
      this.emit(s, s, [{ type: "run.started", runHandle: run }], false, true);
      this.enqueue(s, () => [s.translator.accept(request.params.clientRequestId, run)]);
      this.emit(
        s,
        s,
        [
          { type: "message.open", runHandle: run, itemId: run, channel: "text" },
          { type: "message.close", runHandle: run, itemId: run, channel: "text", text: RESTART_RESUME_NOTICE },
          { type: "run.completed", runHandle: run, status: "completed" },
        ],
        false,
        true,
      );
      return { threadId: thread };
    }
    const echo = request.params.input.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    if (s.shown && same(s.shown.text) === same(echo)) {
      s.shown.resolve(request.params.clientRequestId);
      s.shown = undefined;
      return { threadId: thread };
    }
    if (s.hold && request.method === "turn/start")
      throw new DaemonError("thread_busy", "the session's history is still being shown");
    const at = s.echoes.indexOf(same(echo));
    if (at !== -1) {
      s.echoes.splice(at, 1);
      if (s.adapter.awaitingEcho) this.startBuffered(s, request.params.clientRequestId);
      else {
        const run = s.adapter.activeRun;
        if (run) this.enqueue(s, () => [s.translator.accept(request.params.clientRequestId, run)]);
        else this.answerLateEcho(s, request.params.clientRequestId, echo);
      }
      return { threadId: thread };
    }
    ensureOptions(request.params.options);
    if (request.method === "turn/steer" && request.params.expectedTurnId !== s.adapter.activeRun)
      throw new DaemonError("stale_turn", "the turn being steered is no longer active");
    await this.applyOptions(s, request.params.options);
    await this.prompt(s, request.params.input, request.params.clientRequestId, request.method === "turn/steer");
    return { threadId: thread };
  }

  /**
   * The opened session's transcript, shown as bb shows a conversation: each earlier prompt is sent to the thread as the user's own message, bb sends it back as a turn, and that turn is answered with the session's reply to it. The marker turn bb opened the thread with is answered first. Whatever the live session does meanwhile waits in `hold`. A prompt bb does not take in time falls back to showing it and the rest as quotes.
   */
  private async playHistory(s: Session, markerRequestId: string, snapshot: Snapshot): Promise<void> {
    // Not the handle hydrate() gives a run in progress: the marker's run is complete when that one is flushed from the hold.
    const handle = `marker:${snapshot.lastEventSequence ?? 0}`;
    const { messages, skipped } = recentHistory(snapshot.messages ?? [], snapshot.state.isStreaming === true);
    const segments = s.adapter.segments(messages, handle);
    if (skipped)
      this.deltas(s.claim.bbThreadId, [
        {
          kind: "provider.warning",
          category: "general",
          summary: `${skipped} earlier messages of this session are not shown.`,
        },
      ]);
    this.emit(s, s, [{ type: "run.started", runHandle: handle }], false, true);
    this.enqueue(s, () => [s.translator.accept(markerRequestId, handle)]);
    this.emit(s, s, [{ type: "run.completed", runHandle: handle, status: "completed" }], false, true);
    let at = 0;
    try {
      for (; at < segments.length; at++) {
        const seg = segments[at]!;
        if (seg.prompt === undefined || seg.compaction) {
          this.emit(
            s,
            s,
            seg.compaction
              ? s.adapter.quoted([seg])
              : [
                  { type: "run.started", runHandle: seg.run },
                  ...seg.events,
                  { type: "run.completed", runHandle: seg.run, status: "completed" },
                ],
            false,
            true,
          );
          continue;
        }
        const shown = new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("bb did not send the prompt back")), HISTORY_TURN_MS);
          s.shown = {
            text: seg.prompt!.trim(),
            resolve: (requestId) => {
              clearTimeout(timer);
              resolve(requestId);
            },
          };
        });
        shown.catch(() => undefined);
        await this.tell(s.claim.bbThreadId, seg.prompt, "auto", { model: s.applied.model, level: s.applied.level });
        const requestId = await shown;
        this.emit(s, s, [{ type: "run.started", runHandle: seg.run }], false, true);
        this.enqueue(s, () => [s.translator.accept(requestId, seg.run)]);
        this.emit(
          s,
          s,
          [...seg.events, { type: "run.completed", runHandle: seg.run, status: "completed" }],
          false,
          true,
        );
        await s.queue;
      }
    } catch (error) {
      log(`history shown as quotes from turn ${at}: ${error instanceof Error ? error.message : String(error)}`);
      this.emit(s, s, s.adapter.quoted(segments.slice(at)), false, true);
    } finally {
      s.shown = undefined;
      const held = s.hold ?? [];
      s.hold = undefined;
      for (const [events, lookup] of held) this.emit(s, s, events, lookup);
      // The turn in progress started with a prompt the history leaves out: it is the last user message.
      const asked = (snapshot.messages ?? []).findLast((m) => m.role === "user");
      const prompt = asked ? userText(asked) : "";
      const run = s.adapter.activeRun;
      if (prompt && run && snapshot.state.isStreaming === true)
        this.emit(s, s, [{ type: "user.message", runHandle: run, text: prompt }]);
    }
  }

  /** Opens a session file on a worker; a session another client (the TUI) holds is joined on its live worker instead of refused. */
  private async reopen(create: Record<string, unknown>): Promise<SessionInfo> {
    try {
      return sessionInfo.parse(await this.daemon.request(create));
    } catch (error) {
      const held = heldBy(error);
      if (!held) throw error;
      return sessionInfo.parse(await this.daemon.request({ type: "get_state", activeSessionId: held }));
    }
  }

  /**
   * bb moved the thread to another directory (`update_environment_directory`) and resumed it there. A session's directory is fixed when its worker starts, and a live worker is reused, so a session bb created is moved with `switch_session` (kernel variables survive; the worker is replaced). A session another client runs stays where it is, with a notice.
   */
  private async followDirectory(
    info: SessionInfo,
    adopted: boolean,
    cwd: string | undefined,
    opened: string | undefined,
  ): Promise<{ info: SessionInfo; notice?: string }> {
    if (!cwd) return { info };
    const state = { cwd: info.cwd };
    const real = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    if (!state.cwd || real(state.cwd) === real(cwd)) return { info };
    // An adopted session lives in its own folder by design; only a move of the thread since it was opened is worth saying.
    if (adopted)
      return {
        info,
        ...(opened === undefined || real(opened) === real(cwd)
          ? {}
          : {
              notice: `bb moved this thread to ${cwd}, but this session is run by another client and stays in ${state.cwd}.`,
            }),
      };
    try {
      await this.daemon.request({
        type: "switch_session",
        activeSessionId: info.activeSessionId,
        sessionPath: info.sessionFile,
        cwdOverride: cwd,
      });
      const { sessions } = sessionList.parse(await this.daemon.request({ type: "list" }));
      const moved = sessions.find((row) => row.sessionId === info.sessionId);
      return { info: moved ? { ...info, activeSessionId: moved.activeSessionId } : info };
    } catch (error) {
      log(`could not move the session to ${cwd}: ${error instanceof Error ? error.message : String(error)}`);
      return {
        info,
        notice: `bb moved this thread to ${cwd}, but the session could not follow and stays in ${state.cwd}.`,
      };
    }
  }

  /** Resolve the thread's claim, create (or fork) the daemon session, attach, and announce the identity. */
  private async openSession(request: StartRequest, tools: DynamicTool[]): Promise<{ s: Session; snapshot: Snapshot }> {
    const p = request.params,
      thread = p.threadId;
    let claim = await this.claims.get(thread);
    if (request.method === "thread/resume" && claim && claim.providerThreadId !== p.providerThreadId)
      throw new DaemonError("identity_mismatch");
    if (request.method === "thread/resume" && !claim) throw new DaemonError("unknown_session");
    if (request.method !== "thread/fork" && claim && !existsSync(claim.sessionFile))
      throw new DaemonError("session_file_missing", claim.sessionFile);
    // Instructions and env are create-time config in protocol 7; they cannot change on a live session.
    const bbNote = [
      '`bb` is pre-imported: `await bb.ask_user(question, options)` asks the user a question and blocks until the answer; a slow answer backgrounds the cell and arrives as its [cell-done] notice, so print or return the answer and ask only when it is the next thing you need (the thread takes no new prompts while a question is open). To ask several related things at once use `await bb.ask_form([{"id": "db", "prompt": ..., "header": short label, "options": [str or {"label", "description"}], "multi": bool}])`, which returns {id: answer}. For work with three or more steps keep a visible plan with `await bb.plan([{"step": ..., "status": "pending|active|completed"}])` and call it again with the whole list whenever a step changes.',
      ...(tools.length
        ? [
            `\`await bb.tools()\` lists and \`await bb.call(name, args)\` runs the bb tools: ${tools.map((t) => t.name).join(", ")}.`,
          ]
        : []),
    ].join("\n");
    const create = {
      type: "create",
      config: {
        cwd: p.cwd,
        skills: this.skillsFor(p.cwd),
        appendSystemPrompt: [p.options.instructions, bbNote].filter((x): x is string => !!x),
      },
      launchEnv: p.options.envVars ?? {},
    };
    const resume = request.method === "thread/start" ? p.options.envVars?.[RESUME_SESSION_ENV] : undefined;
    let info: SessionInfo;
    let directoryNotice: string | undefined;
    const instructionsStamp = p.options.instructions ? { instructions: fingerprint(p.options.instructions) } : {};
    if (request.method === "thread/fork") {
      info = await this.fork(request.params.sourceProviderThreadId, request.params.sourceProviderCheckpointId, create);
      claim = {
        bbThreadId: thread,
        providerThreadId: info.sessionId,
        sessionFile: info.sessionFile,
        adopted: false,
        directory: p.cwd,
        ...instructionsStamp,
      };
      await this.claims.save(claim);
    } else if (claim && request.method === "thread/start" && claim.adopted === false && !resume) {
      // bb starts a thread again from scratch after its context was cleared: that is a new Prime session, and the claim moves to it. The old session stays on disk (and on the sessions page).
      const old = claim.providerThreadId;
      info = sessionInfo.parse(await this.daemon.request(create));
      claim = {
        bbThreadId: thread,
        providerThreadId: info.sessionId,
        sessionFile: info.sessionFile,
        adopted: false,
        directory: p.cwd,
        ...instructionsStamp,
      };
      await this.claims.save(claim);
      await this.unload(old);
    } else if (claim) {
      info = await this.reopen({ ...create, sessionPath: claim.sessionFile });
      if (claim.adopted !== true && p.options.instructions && claim.instructions !== instructionsStamp.instructions) {
        // A live worker keeps the text it was created with: changed bb instructions reach it as a note ahead of the next turn.
        if (claim.instructions !== undefined)
          await this.daemon
            .request({
              type: "append_custom_message",
              activeSessionId: info.activeSessionId,
              message: {
                customType: "bb_instructions",
                content: `[bb instructions changed]\n\n${p.options.instructions}`,
                display: false,
              },
            })
            .catch((error: unknown) => log(`could not refresh the bb instructions: ${String(error)}`));
        claim = { ...claim, ...instructionsStamp };
        await this.claims.save(claim);
      }
      // A claim from before the flag existed: bb's thread metadata says whether the session was opened from the sessions page, and passes that on as this variable.
      if (claim.adopted === undefined) {
        claim = { ...claim, adopted: Boolean(p.options.envVars?.[RESUME_SESSION_ENV]) };
        await this.claims.save(claim);
      }
      directoryNotice = await this.followDirectory(info, claim.adopted === true, p.cwd, claim.directory).then((r) => {
        info = r.info;
        return r.notice;
      });
      if (p.cwd && claim.directory !== p.cwd) {
        claim = { ...claim, directory: p.cwd };
        await this.claims.save(claim);
      }
    } else {
      info = resume
        ? await this.reopen({ ...create, sessionPath: resume })
        : sessionInfo.parse(await this.daemon.request(create));
      claim = {
        bbThreadId: thread,
        providerThreadId: info.sessionId,
        sessionFile: info.sessionFile,
        adopted: Boolean(resume),
        directory: p.cwd,
        ...(resume ? {} : instructionsStamp),
      };
      await this.claims.save(claim);
    }
    if (info.sessionId !== claim.providerThreadId) throw new DaemonError("identity_mismatch");
    const { snapshot } = attachInfo.parse(
      await this.daemon.request({ type: "attach", activeSessionId: info.activeSessionId, capabilities: ATTACH }),
    );
    this.notify("thread/identity", {
      threadId: thread,
      providerThreadId: claim.providerThreadId,
      sessionRestorable: true,
    });
    this.deltas(thread, [{ kind: "session.reset" }]);
    if (directoryNotice)
      this.deltas(thread, [{ kind: "provider.warning", category: "general", summary: directoryNotice }]);
    const s: Session = {
      claim,
      activeId: info.activeSessionId,
      adapter: Object.assign(new DaemonEventAdapter(info.activeSessionId), { holdForeignStart: true }),
      translator: new PrimeEventTranslator(undefined, this.imageDir),
      unsubscribe: () => {},
      applied: {},
      ...(resume ? { history: snapshot } : {}),
      children: new Map(),
      queue: Promise.resolve(),
      create,
      registry: { socket: bbSocketPath(thread), threadId: thread },
      unregister: () => {},
      edits: new Map(),
      echoes: [],
      steered: [],
      bbCalls: 0,
    };
    s.unsubscribe = this.daemon.onSessionEvent((frame) => this.onEvent(s, s, frame));
    this.sessions.set(thread, s);
    return { s, snapshot };
  }

  /** The kernel's `bb` module reaches this session over its socket, found through the registry file. */
  private async serveTools(s: Session, tools: DynamicTool[]): Promise<void> {
    const thread = s.claim.bbThreadId;
    const host: ToolHost = {
      thread,
      providerThreadId: s.claim.providerThreadId,
      adapter: s.adapter,
      edits: s.edits,
      get bbCalls() {
        return s.bbCalls;
      },
      set bbCalls(n: number) {
        s.bbCalls = n;
        // A question waiting for its answer keeps the turn open: bb shows a thread with a pending question as running, not idle.
        s.adapter.holdEnd = n > 0;
      },
      push: (task) => this.enqueue(s, task),
      emit: (events) => this.emit(s, s, events),
      skills: () => s.translator.skills,
      skillCalled: (cell) => s.translator.noteSkillCall(cell),
      callsEnded: () => {
        if (s.adapter.pendingEnd) void this.settleEnd(s, s);
      },
    };
    await new Promise<void>((resolve, reject) => {
      s.tools = serveBb(
        s.registry.socket,
        bbHandlers(host, tools, {
          forward: (call) =>
            this.toolCalls.forwardToolCall({
              ...call,
              providerThreadId: s.claim.providerThreadId,
              threadId: thread,
              scope: s,
            }),
          ask: (payload) =>
            this.interactions.request({
              providerThreadId: s.claim.providerThreadId,
              threadId: thread,
              turnId: null,
              payload,
            }),
        }),
        undefined,
        (endpoint) => {
          s.registry.socket = endpoint;
          try {
            s.unregister = registerBbSession(s.claim.providerThreadId, s.registry);
            resolve();
          } catch (error) {
            s.tools?.close();
            reject(error);
          }
        },
      );
      s.tools.on("close", () => s.unregister());
      s.tools.once("error", reject);
    });
  }

  /** Apply bb's picker state, then render the attach snapshot, the running children and the slash commands. */
  private async hydrateSession(s: Session, options: BridgeExecutionOptions, snapshot: Snapshot): Promise<void> {
    const prime = await readPrimeSettings();
    s.adapter.autoCompactPercent = prime.autoCompaction ? prime.compactionThresholdPercent : undefined;
    try {
      if (s.claim.adopted) {
        // Attaching is passive. Prime's snapshot, not bb's requested picker options, records what is applied.
        const { model, thinkingLevel, serviceTier } = snapshot.state;
        s.applied = {
          model: model ? JSON.stringify([model.provider, model.id]) : undefined,
          level: thinkingLevel === undefined ? undefined : bbLevel(thinkingLevel),
          tier: serviceTier ?? undefined,
        };
      } else await this.applyOptions(s, options);
    } catch (e) {
      await this.release(s);
      throw e;
    }
    // A session that is working now: its settled history first, then the run in progress.
    if (s.history) s.hold = [];
    s.adapter.skipUnfinished = snapshot.state.isStreaming === true;
    const baseline = await usageBaseline(this.daemon, s.activeId);
    const hydrated = s.adapter.hydrate(snapshot.state, `attach:${snapshot.lastEventSequence ?? 0}`);
    const { children } = childList.parse(
      await this.daemon.request({ type: "get_rlm_children", activeSessionId: s.activeId }),
    );
    this.feed.begin(s, children);
    const liveChildren = await this.feed.liveChildren(s, children);
    s.adapter.childWorking = (id) => this.feed.working(id);
    this.emit(s, s, [
      ...baseline,
      ...hydrated,
      ...(snapshot.state.isStreaming
        ? s.adapter.inFlight(snapshot.messages ?? [], `attach:${snapshot.lastEventSequence ?? 0}`)
        : []),
      ...this.openChildren(s, liveChildren, snapshot.lastEventSequence ?? 0),
    ]);
    const rows = await this.commandRows(s.activeId);
    const commands = commandsOf(rows);
    // A skill says in its frontmatter how a call to it is shown; the file is read once per attach.
    s.translator.skills = await skillsOf(rows);
    this.deltas(s.claim.bbThreadId, [
      { kind: "extension.state", extensionKind: "bb/provider-commands", payload: { commands } },
    ]);
    this.childThreadMisses.clear();
    void this.feed.attach(s).finally(() => void this.driveChildren(s));
    const { schemaRevision, appVersion } = this.daemon;
    if (
      schemaRevision !== null &&
      schemaRevision > SUPPORTED_DAEMON.testedRevision &&
      !this.noticed.has(s.claim.providerThreadId)
    ) {
      this.noticed.add(s.claim.providerThreadId);
      this.deltas(s.claim.bbThreadId, [
        { kind: "provider.warning", category: "general", summary: NEWER_DAEMON_NOTICE(appVersion) },
      ]);
    }
  }
  /** Sessions already told that the daemon is newer than the tested one. */
  private readonly noticed = new Set<string>();

  /** The subagents working now as open delegation cards. bb takes an item only inside a turn, so with no run in progress they go in a turn of their own that ends at once; the cards stay open. */
  private openChildren(s: Session, children: ChildSnapshot[], sequence: number): PrimeEvent[] {
    if (!children.length) return [];
    const run = s.adapter.activeRun ?? `children:${sequence}`;
    const cards = children.map((c) => childEvent({ ...c, status: "running" }, run));
    return s.adapter.activeRun
      ? cards
      : [
          { type: "run.started", runHandle: run },
          ...cards,
          { type: "run.completed", runHandle: run, status: "completed" },
        ];
  }

  private async prompt(s: Session, input: PromptInput[], clientRequestId: string, steer: boolean): Promise<void> {
    const runHandle = `run:${clientRequestId}`;
    if (!steer && isStandaloneBuiltinCompactCommand(input)) {
      this.emit(s, s, s.adapter.compact(runHandle));
      this.enqueue(s, () => [s.translator.accept(clientRequestId, runHandle)]);
      void this.daemon.request({ type: "compact", activeSessionId: s.activeId }, { timeoutMs: null }).then(
        () => this.emit(s, s, s.adapter.settle()),
        (error: Error) => this.emit(s, s, s.adapter.settle(error.message)),
      );
      return;
    }
    const bash = steer ? undefined : userBashCommand(input);
    if (bash) {
      this.emit(s, s, s.adapter.userBash(runHandle));
      this.enqueue(s, () => [s.translator.accept(clientRequestId, runHandle)]);
      void this.daemon
        .request({ type: "execute_bash", activeSessionId: s.activeId, ...bash })
        .catch((error: Error) => this.emit(s, s, s.adapter.settle(error.message)));
      return;
    }
    const { text, images } = await promptParts(input);
    if (!text.trim() && !images.length) throw new DaemonError("empty_input");
    if (steer) {
      s.steered.push(same(text));
      await this.daemon
        .request({ type: "steer", activeSessionId: s.activeId, message: text, images })
        .catch((error) => {
          s.steered.splice(s.steered.indexOf(same(text)), 1);
          throw error;
        });
    }
    // streamingBehavior lifts the daemon's queued-input suspension left by abort/compact; on an idle session the prompt still runs at once.
    else {
      s.adapter.expectRun(runHandle);
      await this.daemon.request({
        type: "prompt",
        activeSessionId: s.activeId,
        message: text,
        images,
        streamingBehavior: "followUp",
      });
      // bb stores input.accepted only inside an open turn; open it now, the daemon's agent_start reuses this handle.
      this.emit(s, s, [{ type: "run.started", runHandle }]);
    }
    const run = s.adapter.activeRun ?? runHandle;
    this.enqueue(s, () => [s.translator.accept(clientRequestId, run)]);
  }

  /** The source stays untouched: the daemon's fork replaces the worker's session in place, so it runs on an exported copy in the source's sessions dir, where the fork file lands beside it as an ordinary session. */
  private async fork(
    sourceProviderThreadId: string,
    checkpoint: string | undefined,
    create: Record<string, unknown>,
  ): Promise<SessionInfo> {
    const source = await this.claims.session(sourceProviderThreadId);
    if (!source) throw new DaemonError("unknown_session");
    if (!existsSync(source.sessionFile)) throw new DaemonError("session_file_missing", source.sessionFile);
    const sourceWorker = sessionInfo.parse(
      await this.daemon.request({ type: "create", sessionPath: source.sessionFile, config: create.config }),
    );
    const copy = join(dirname(sourceWorker.sessionFile), `${randomUUID()}.jsonl`);
    await this.daemon.request({
      type: "export_jsonl",
      activeSessionId: sourceWorker.activeSessionId,
      outputPath: copy,
    });
    const { activeSessionId } = sessionInfo.parse(await this.daemon.request({ ...create, sessionPath: copy }));
    const entryId = checkpoint ?? (await this.lastEntry(activeSessionId, "*"));
    await this.daemon.request({ type: "fork", activeSessionId, entryId, position: "at" });
    const forked = sessionInfo.parse(await this.daemon.request({ type: "get_state", activeSessionId }));
    await Promise.all(
      [copy, copy.replace(/\.jsonl$/, ".info-cache.json"), copy.replace(/\.jsonl$/, ".window-cache.json")].map((file) =>
        rm(file, { force: true }),
      ),
    );
    return forked;
  }
  private async lastEntry(activeSessionId: string, role: string): Promise<string | undefined> {
    const { messages } = entryIds.parse(
      await this.daemon.request({ type: "get_session_messages", activeSessionId, start: -1, limit: 1, roles: [role] }),
    );
    return messages[0]?.id;
  }

  private onEvent(s: Session, stream: Stream, frame: SessionEvent): void {
    if (frame.activeSessionId !== stream.activeId) return;
    const events = stream === s ? dropReportedDiffs(stream.adapter.apply(frame), s.edits) : stream.adapter.apply(frame);
    if (stream === s) this.feed.onSessionEvent(s, frame);
    if (stream === s && (frame.event.type === "goal_update" || events.some((e) => FACT_EVENTS.has(e.type))))
      this.factsChanged(s.claim.bbThreadId);
    if (stream === s && frame.event.type === "rlm_child_update") {
      const record = childSnapshot.safeParse(frame.event.child);
      if (record.success) {
        childRecordChanged(this, record.data.id, record.data.status);
        void this.driveChildren(s);
      }
    }
    this.emit(s, stream, events);
    if (stream.adapter.pendingEnd) void this.settleEnd(s, stream);
    if (stream === s) {
      // Consuming a shell result in a cell can suppress its bash-done notice.
      if (
        events.some(
          (e) =>
            e.type === "run.completed" ||
            (e.type === "tool.close" &&
              (e.details?.bashCommands || (e.name === "python_repl" && s.adapter.hasRunningShell))),
        )
      )
        void this.feed.pollShells(s);
      return;
    }
    const child = stream as Child;
    for (const e of events) {
      if (e.type === "tool.close") child.lastTool = e.name;
      if (e.type === "progress.note") child.note = e.message;
    }
    if (events.some((e) => e.type === "tool.close" || e.type === "message.close" || e.type === "progress.note")) {
      const toolCalls = child.adapter.finishedToolCalls;
      const summary = [
        `running ${Math.round((Date.now() - child.started) / 1000)}s`,
        `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`,
        ...(child.lastTool ? [`last: ${child.lastTool}`] : []),
        ...(child.note ? [child.note] : []),
      ].join(" · ");
      this.enqueue(s, () => s.translator.delegationProgress(child.delegation, summary));
    }
  }

  /**
   * bb released a mirrored prompt after the run it belongs to ended (its concurrency limit held it): the prompt is already answered by the
   * daemon, so the turn bb opened for it is accepted and completed here, empty, and nothing reaches the daemon.
   */
  private answerLateEcho(s: Session, clientRequestId: string, text: string): void {
    const run = `echo:${clientRequestId}`;
    this.emit(s, s, [{ type: "run.started", runHandle: run }], false, true);
    this.enqueue(s, () => [s.translator.accept(clientRequestId, run)]);
    this.emit(s, s, [{ type: "run.completed", runHandle: run, status: "completed" }], false, true);
    log(`a mirrored prompt was released late and answered without the daemon (${text.length} chars)`);
  }

  /** A prompt typed in another client becomes the user's own message in bb by sending it to the thread as a steer, which bb shows as a message from the user and sends back to this bridge. */
  /** bb took the prompt (or did not): the turn of the other client opens now, with what came after it. */
  private startBuffered(s: Session, accepted?: string): void {
    const run = s.adapter.activeRun;
    const later = (s.buffered ?? []).flat();
    s.buffered = undefined;
    this.emit(s, s, s.adapter.startRun());
    if (accepted && run) this.enqueue(s, () => [s.translator.accept(accepted, run)]);
    this.emit(s, s, later);
  }
  private async echo(s: Session, text: string, run: string, mode: "steer" | "auto"): Promise<void> {
    s.echoes.push(same(text));
    await s.queue;
    let queued = false;
    const failed = await this.tell(s.claim.bbThreadId, text, mode, {
      model: s.applied.model,
      level: s.applied.level,
    }).then(
      (said) => {
        // bb holds a message it cannot dispatch yet (its concurrency limit, a busy workspace): the echo may be far off, so the run is shown now.
        queued = typeof said === "string" && /\bqueued\b/i.test(said);
        return undefined;
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    if (failed === undefined) {
      if (queued && s.adapter.awaitingEcho) this.startBuffered(s);
      return;
    }
    log(`could not show a prompt as a user message: ${failed}`);
    // bb refused the tell, so no turn is coming back for it: the same text typed in bb later is a new prompt.
    const pending = s.echoes.indexOf(same(text));
    if (pending !== -1) s.echoes.splice(pending, 1);
    if (s.adapter.awaitingEcho) this.startBuffered(s);
    this.emit(s, s, s.adapter.quote(run, text));
  }
  /** Every delta of a session leaves through one serialized queue: the translators are stateful, and a turn's checkpoint lookup must not reorder what follows it. */
  private enqueue(s: Session, task: () => ThreadDelta[] | Promise<ThreadDelta[]>): void {
    s.queue = s.queue.then(task).then(
      (deltas) => this.deltas(s.claim.bbThreadId, deltas),
      (error) =>
        this.deltas(s.claim.bbThreadId, [
          { kind: "provider.error", message: error instanceof Error ? error.message : String(error), willRetry: false },
        ]),
    );
  }
  /** Probe the daemon while a run is open. A killed supervisor can leave the socket open (its workers hold it), so no close event ever comes; the thread would stay "running" for as long as the daemon is down. */

  /** The main stream's run.completed carries the checkpoint (the turn's last assistant entry id). While an adopted session's history plays, the live session's events wait in `hold`. */
  private emit(s: Session, stream: Stream, events: PrimeEvent[], lookup = true, now = false): void {
    events = events.filter((e) => e.type !== "delegation" || !isRefineWorker(e.label));
    if (!events.length) return;
    if (stream === s && s.hold && !now) {
      s.hold.push([events, lookup]);
      return;
    }
    if (stream === s) {
      const waiting = s.adapter.awaitingEcho;
      events = events.filter((e) => {
        if (e.type !== "user.message") return true;
        const own = s.steered.indexOf(same(e.text));
        if (own !== -1) return void s.steered.splice(own, 1);
        void this.echo(s, e.text, e.runHandle, waiting ? "auto" : "steer");
        return true;
      });
      if (events.some((e) => e.type === "run.completed")) s.steered.length = 0;
      if (!events.length) return;
      if (waiting) {
        s.buffered ??= [];
        s.buffered.push(events.filter((e) => e.type !== "user.message"));
        return;
      }
    }
    this.enqueue(s, async () => {
      const done = stream === s ? events.findIndex((e) => e.type === "run.completed") : -1;
      if (done !== -1 && lookup) {
        const providerCheckpointId = await this.lastEntry(s.activeId, "assistant").catch(() => undefined);
        if (providerCheckpointId)
          events = events.with(done, {
            ...(events[done] as Extract<PrimeEvent, { type: "run.completed" }>),
            providerCheckpointId,
          });
      }
      for (const e of events)
        if (e.type === "delegation") {
          if (e.status === "running") {
            if (!s.children.has(e.childHandle)) void this.attachChild(s, e.itemId, e.childHandle);
          } else {
            const child = s.children.get(e.childHandle);
            if (child) void this.detachChild(s, child);
          }
        }
      return events.flatMap((e) => stream.translator.translate(e));
    });
  }

  private async attachChild(s: Session, delegation: string, activeId: string): Promise<void> {
    const child: Child = {
      delegation,
      activeId,
      started: Date.now(),
      adapter: new DaemonEventAdapter(),
      translator: new PrimeEventTranslator(delegation, this.imageDir),
      unsubscribe: () => {},
    };
    s.children.set(activeId, child);
    // A fresh child's worker may not accept attach for a few seconds after rlm_child_update.
    let attached;
    for (let attempt = 0; ; attempt++) {
      try {
        attached = attachInfo.parse(
          await this.daemon.request({ type: "attach", activeSessionId: activeId, capabilities: ATTACH }),
        );
        break;
      } catch (error) {
        if (s.children.get(activeId) !== child) return;
        if (attempt === 10) {
          log(`child ${activeId} attach failed: ${error instanceof Error ? error.message : String(error)}`);
          s.children.delete(activeId);
          return;
        }
        // The worker says it is ready by a roster change; the bound only keeps a silent daemon from holding the attach for ever.
        await this.daemon.nextFrame((frame) => frame.type === "roster_update", ATTACH_WAIT_MS);
      }
    }
    if (s.children.get(activeId) !== child) return;
    this.daemon.hold(activeId);
    child.unsubscribe = this.daemon.onSessionEvent((frame) => this.onEvent(s, child, frame));
    const handle = `attach:${attached.snapshot.lastEventSequence ?? 0}`;
    this.emit(
      s,
      child,
      attached.snapshot.state.isStreaming
        ? child.adapter.hydrate(attached.snapshot.state, handle)
        : child.adapter.replay(attached.snapshot.messages ?? [], handle),
    );
  }

  private async detachChild(s: Session, child: Child): Promise<void> {
    child.unsubscribe();
    s.children.delete(child.activeId);
    this.emit(s, child, child.adapter.interrupt());
    await this.daemon.drop(child.activeId);
  }

  /** Stops the session's live worker, which keeps the daemon's resources until it is evicted; the session file stays. Another client's attach or a running turn keeps it. */
  private async unload(sessionId: string): Promise<void> {
    try {
      const { sessions } = sessionList.parse(await this.daemon.request({ type: "list" }));
      const row = sessions.find((r) => r.sessionId === sessionId);
      if (!row || (row.attachedClients as number | undefined) || row.activity === "working") return;
      await this.daemon.request({ type: "kill", activeSessionId: row.activeSessionId });
    } catch {
      // best effort: the daemon's own idle eviction is the backstop
    }
  }
  private async release(s: Session): Promise<void> {
    s.unsubscribe();
    this.feed.release(s);
    this.slices.forget(s.claim.bbThreadId);
    clearTimeout(this.factsPending.get(s.claim.bbThreadId));
    this.factsPending.delete(s.claim.bbThreadId);
    s.tools?.close();
    this.toolCalls.resolvePendingToolCalls(s, "bb thread session closed");
    this.sessions.delete(s.claim.bbThreadId);
    await Promise.all([...s.children.values()].map((child) => this.detachChild(s, child)));
    this.enqueue(s, () => s.translator.interruptDelegations());
    await s.queue;
    await this.daemon.request({ type: "detach", activeSessionId: s.activeId }).catch(() => {});
  }
  private readonly warnedStale = new Set<string>();
  /** A newer build is installed but this process cannot move to it (bb re-attaches a thread only on its next message): say so once per thread. */
  warnStale(): void {
    for (const s of this.sessions.values()) {
      if (this.warnedStale.has(s.claim.bbThreadId)) continue;
      this.warnedStale.add(s.claim.bbThreadId);
      this.deltas(s.claim.bbThreadId, [{ kind: "provider.warning", category: "general", summary: STALE_BUILD_NOTICE }]);
    }
  }

  /**
   * Nothing of a bb thread's own is mid-flight: no run, request, bb call or question. The only moment a newer build can take over.
   * A subagent that is running does not count: its card and its child thread are closed and shown again from the daemon's state, as a
   * thread/resume does.
   */
  hasSession(thread: string): boolean {
    return this.sessions.has(thread);
  }

  idle(): boolean {
    if (!this.initialized || this.busy.size || this.interactions.pending()) return false;
    return [...this.sessions.values()].every((s) => this.sessionIdle(s));
  }
  private sessionIdle(s: Session): boolean {
    return !(
      s.bbCalls ||
      s.translator.backgroundOpen ||
      s.adapter.activeRun ||
      s.adapter.pendingEnd ||
      s.hold?.length ||
      s.buffered?.length ||
      s.shown ||
      s.echoes.length ||
      s.recovering
    );
  }
  /** The threads this logic serves and whether each can move to a newer build now: a thread's own idle moment, not the process's. */
  threads(): { thread: string; idle: boolean }[] {
    if (!this.initialized) return [];
    return [
      ...[...this.sessions.values()].map((s) => ({
        thread: s.claim.bbThreadId,
        idle:
          !this.busy.has(s.claim.bbThreadId) &&
          this.sessionIdle(s) &&
          !drivenChildrenBusy(s.claim.providerThreadId) &&
          s.launch !== undefined,
      })),
      ...childThreadStates(this),
    ];
  }
  /** Lets one idle thread go (detach only) and says how to attach it again; its driven subagent threads go with it, the newer logic drives them again. */
  async takeThread(thread: string): Promise<{ method: string; params: unknown }[] | undefined> {
    const s = this.sessions.get(thread);
    if (!s) return takeChildThread(this, thread);
    const held = this.busy.has(thread)
      ? "busy"
      : !this.sessionIdle(s)
        ? "session"
        : drivenChildrenBusy(s.claim.providerThreadId)
          ? "driven children"
          : !s.launch
            ? "no launch"
            : undefined;
    debug(`takeThread ${thread}: ${held ? `kept (${held})` : "moved"}`);
    if (held || !s.launch) return undefined;
    const launch = s.launch;
    await releaseDrivenChildren(this, s.claim.providerThreadId);
    await this.release(s);
    return [launch];
  }

  /** What a newer build needs to attach the same threads: the setup requests and one thread/resume per thread. */
  state(): LogicState {
    const setup = ["initialize", "skills/configure"].flatMap((method) => {
      const request = this.setup.get(method);
      return request ? [{ method, params: request.params }] : [];
    });
    const threads = [...[...this.sessions.values()].flatMap((s) => (s.launch ? [s.launch] : [])), ...childLaunches()];
    return { setup, threads };
  }

  /** Attach again, one at a time, what the previous build had attached. A thread that will not attach is tried once more, then told so. */
  async restore(state: LogicState): Promise<void> {
    let id = 0;
    for (const { method, params } of [...state.setup, ...state.threads]) {
      const decoded = decodePrimeBridgeRequest({ jsonrpc: "2.0", id: `handover-${++id}`, method, params });
      if (decoded.kind !== "request") throw new DaemonError("handover_state", `${method} did not decode`);
      const attach = () => this.request(decoded.request);
      const attached = await attach().then(
        () => true,
        async (first: unknown) => {
          log(`could not attach ${method} again, retrying: ${first instanceof Error ? first.message : String(first)}`);
          return attach().then(
            () => true,
            (error: unknown) => {
              log(`could not attach ${method} again: ${error instanceof Error ? error.message : String(error)}`);
              return false;
            },
          );
        },
      );
      const thread = (params as { threadId?: string }).threadId;
      if (!attached && thread)
        this.deltas(thread, [{ kind: "provider.warning", category: "general", summary: LOST_LINK_NOTICE }]);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.release(s)));
    await releaseChildThreads(this);
    this.daemon.close();
  }
}

type ThreadIsLive = (threadId: string) => Promise<"live" | "gone" | "deleted" | "unknown">;
type Tell = (
  threadId: string,
  text: string,
  mode: "steer" | "auto",
  options: { model?: string; level?: string },
) => Promise<string | void>;
const BB_CLI = join(homedir(), ".bb", "bin", "bb");
const SHOW_TIMEOUT_MS = 10_000;
const LOST_LINK_NOTICE = "bb lost the link to this session. Send a message to reconnect.";
const STALE_BUILD_NOTICE =
  "This thread runs an older Prime plugin build. It moves to the current build by itself the next time it is idle.";
function runBb(args: string[], stdin = "", timeoutMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const cli = spawn(existsSync(BB_CLI) ? BB_CLI : "bb", args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
    let stdout = "",
      stderr = "";
    cli.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    cli.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    cli.on("error", reject);
    cli.on("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `bb exited with ${code}`)),
    );
    cli.stdin.end(stdin);
  });
}
const tellThread: Tell = async (threadId, text, mode, options) =>
  runBb(
    [
      "thread",
      "tell",
      threadId,
      "--message-file",
      "-",
      "--mode",
      mode,
      ...(options.model ? ["--model", options.model] : []),
      ...(options.level ? ["--reasoning-level", options.level] : []),
    ],
    text,
  );

/** Whether the bb thread is still open and no server move is stopping it: bb marks a thread archived or deleted before it stops it, and the stop reaches the provider without saying why, so this tells the Stop button from archive, delete and server move. "unknown" when bb could not be asked. */
const threadIsLive: ThreadIsLive = async (threadId) => {
  try {
    const [shown, move] = await Promise.all([
      runBb(["thread", "show", threadId, "--json"], "", SHOW_TIMEOUT_MS),
      runBb(["server", "move", "status", "--json"], "", SHOW_TIMEOUT_MS),
    ]);
    return stopIntent(JSON.parse(shown), JSON.parse(move));
  } catch (error) {
    return /not found|404/i.test(error instanceof Error ? error.message : "") ? "deleted" : "unknown";
  }
};

/** The bridge's logic: everything a process does for bb except owning its binding (see logic-contract.ts). */
export function createPrimeLogic(
  daemon: DaemonClient,
  write: (line: string) => void,
  tell: Tell = tellThread,
  isLive: ThreadIsLive = threadIsLive,
  bb?: (args: string[]) => Promise<unknown>,
): BridgeLogic {
  const io = createBridgeIo<{ jsonrpc: "2.0"; id?: string; method: string; params: unknown } | BridgeToolCallRequest>({
    write,
  });
  const toolCalls = createPendingToolCallTracker({ sendToolCall: (request) => io.send(request) });
  const interactions = createInteractionRequester((request) => io.send(request));
  const bridge = new PrimeBridge(
    daemon,
    (method, params) => io.send({ jsonrpc: "2.0", method, params }),
    toolCalls,
    interactions,
    tell,
    isLive,
    bb,
  );
  const handleLine = createBridgeLineHandler({
    handleParsedMessage(raw) {
      const response = decodeBridgeJsonRpcResponse(raw);
      if (response && (toolCalls.handleToolCallResponse(response) || interactions.handleResponse(response))) return;
      const decoded = decodePrimeBridgeRequest(raw);
      if (decoded.kind === "ignored") return;
      if (decoded.kind !== "request") {
        io.sendError(
          decoded.id,
          decoded.kind === "unknown-method"
            ? BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND
            : BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
          "Unsupported method or invalid parameters",
        );
        return;
      }
      runBridgeRequest({
        request: decoded.request,
        sendError: io.sendError,
        async handleRequest(request) {
          io.sendResult(
            request.id,
            await bridge.request(request).catch((error: unknown) => {
              throw bridgeError(error);
            }),
          );
        },
      });
    },
  });
  return {
    handleLine,
    start: (context) => {
      bridge.dataDir = context.dataDir;
      bridge.claims = new ClaimStore(join(context.dataDir, "claims"));
      if (context.handover) return;
    },
    idle: () => bridge.idle(),
    threads: () => bridge.threads(),
    takeThread: (thread) => bridge.takeThread(thread),
    state: () => bridge.state(),
    restore: (state) => bridge.restore(state),
    warnStale: () => bridge.warnStale(),
    close: () => bridge.close(),
  };
}

const stdout = (line: string) => void process.stdout.write(line);

/** The entry without a shim: one logic for the life of the process. The conformance tests drive this one. */
export function createPrimeBridgeEntry(
  daemon: DaemonClient,
  write: (line: string) => void = stdout,
  tell: Tell = tellThread,
  isLive: ThreadIsLive = threadIsLive,
) {
  const logic = createPrimeLogic(daemon, write, tell, isLive);
  const close = async () => {
    await logic.close().catch(() => {});
    process.exit(0);
  };
  return experimental_defineProviderBridge({
    handleLine: (line) => logic.handleLine(line),
    start: (context) => logic.start(context),
    onClose: close,
    onSigterm: close,
    onSigint: close,
  });
}

/** What a newer build is loaded from: the shim of an older process calls this to get the new logic. */
export { LOGIC_CONTRACT };
export const createLogic: LogicFactory = (host) => createPrimeLogic(new DaemonClient(), (line) => host.write(line));

/** Events after which the cost rows, the goal, the heartbeats or the harness may have changed. */
const FACT_EVENTS = new Set(["message.usage", "compaction.ended", "run.completed", "notice"]);
const ATTACH_WAIT_MS = 2000;
const FACTS_DEBOUNCE_MS = 1500;
/** The entry bb loads: a shim that keeps this process (and bb's bindings to it) across plugin updates. */
function createShimEntry() {
  const shim = new BridgeShim({ factory: createLogic, buildId: ownBuildId(), write: stdout, log });
  const close = async () => {
    await shim.close().catch(() => {});
    process.exit(0);
  };
  return experimental_defineProviderBridge({
    handleLine: (line) => shim.handleLine(line),
    start: (context) => shim.start(context),
    onClose: close,
    onSigterm: close,
    onSigint: close,
  });
}
export const experimental_providerBridge = createShimEntry();
