import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AGENT_STATES } from "./agent-state.js";
import { goalSchema, harnessSummarySchema, heartbeatsSchema, schedulesSchema, usageSchema } from "./state.js";
const lineageRowSchema = z.object({
  /** The durable session id: stable while a worker loads and unloads. */
  sessionId: z.string(),
  /** The session this subagent belongs to, resolved by its parent's file; null for a root (also a fork, and a subagent whose parent is unknown). */
  parentSessionId: z.string().nullable(),
  isSubagent: z.boolean(),
  /** The model and thinking level the session runs with: bb opens its thread with them. */
  model: z.object({ provider: z.string(), id: z.string() }).nullable(),
  thinking: z.string().nullable(),
  /** The folder is a home directory or the root: too broad to add as a bb project. */
  homeLike: z.boolean(),
  /** What the daemon says is wrong with the session, if anything: the roster's failed / recovering label, a worker that is not ready, a quota park. */
  attention: z.enum(["failed", "recovering", "parked"]).nullable(),
  /** The loaded worker's id (null while no worker is loaded), the subagent's own id, its parent's worker id, and the session's own name: what the actions need. */
  workerId: z.string().nullable(),
  childId: z.string().nullable(),
  parentWorkerId: z.string().nullable(),
  name: z.string(),
  status: z.enum(AGENT_STATES),
  /** archived = stopped; the TUI lists it under Inactive, here it needs the Archived filter. */
  lifecycle: z.enum(["live", "archived"]),
  label: z.string(),
  sessionFile: z.string().nullable(),
  cwd: z.string().nullable(),
  /** Spend of the session and its subagents, and of the session alone. */
  cost: z.number().nullable(),
  ownCost: z.number().nullable(),
  /** The prime TUI's sort key: when the session last worked (the file's mtime when the daemon has none), and when it was created, ISO. */
  lastActivityAt: z.string().nullable(),
  created: z.string().nullable(),
  /** Another client (the Prime TUI, say) is attached to the session. */
  attached: z.boolean(),
  /** The session's own heartbeat jobs, and how many of them are active (not paused). */
  heartbeats: z.object({ total: z.number(), active: z.number() }),
});
/** The bb project the session's folder is in: its own (`exact`) or the nearest one above it. */
const projectHitSchema = z.object({ id: z.string(), name: z.string(), path: z.string(), exact: z.boolean() });
const lineageRosterSchema = z.object({ sessions: z.array(lineageRowSchema) });
/** The app-facing roster names the machine each session lives on. */
const appRosterSchema = z.object({
  sessions: z.array(
    lineageRowSchema.extend({
      hostId: z.string(),
      threadId: z.string().nullable(),
      project: projectHitSchema.nullable(),
    }),
  ),
  /** Machines whose roster could not be read. */
  errors: z.array(z.object({ hostId: z.string(), message: z.string() })),
});
export type AppLineageRow = z.infer<typeof appRosterSchema>["sessions"][number];
export type LineageRow = z.infer<typeof lineageRowSchema>;
/** What the sessions page asks of the daemon: the prime TUI's stop, delete and rename. */
const sessionActionSchema = z.discriminatedUnion("action", [
  /** A loaded session: stop its worker (`kill`); the session stays resumable. */
  z.object({ action: z.literal("archive"), activeSessionId: z.string() }),
  /** A running subagent: stop it through its parent's session. */
  z.object({ action: z.literal("stopSubagent"), parentActiveSessionId: z.string(), childId: z.string() }),
  /** An idle subagent: delete it through its parent's session. */
  z.object({ action: z.literal("deleteSubagent"), parentActiveSessionId: z.string(), childId: z.string() }),
  /** A session without a worker: delete its file. */
  z.object({ action: z.literal("deleteFile"), sessionFile: z.string() }),
  /** `rename` for a loaded session, `rename_saved_session` for the file of one that is not. */
  z.object({
    action: z.literal("rename"),
    activeSessionId: z.string().nullable(),
    sessionFile: z.string(),
    name: z.string(),
  }),
]);
export type SessionAction = z.infer<typeof sessionActionSchema>;
const sessionActionResultSchema = z.object({ ok: z.boolean(), message: z.string() });
export type SessionActionResult = z.infer<typeof sessionActionResultSchema>;
/** What the Info tab shows, read from the daemon at once: used while no bridge is attached to push it, and by `bb prime`. */
const snapshotSchema = z.object({
  heartbeats: heartbeatsSchema,
  schedules: schedulesSchema,
  usage: usageSchema,
  harness: harnessSummarySchema.nullable(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
const sessionStatsSchema = z.object({
  sessionFile: z.string(),
  sessionId: z.string(),
  userMessages: z.number(),
  assistantMessages: z.number(),
  toolCalls: z.number(),
  toolResults: z.number(),
  totalMessages: z.number(),
  cost: z.number(),
});
export type SessionStats = z.infer<typeof sessionStatsSchema>;
const mcpConnectionsSchema = z.object({
  connected: z.array(z.object({ server: z.string(), label: z.string(), transport: z.string() })),
});
export type McpConnections = z.infer<typeof mcpConnectionsSchema>;
const HEARTBEAT_ACTIONS = ["pause", "resume"] as const;
export type HeartbeatAction = (typeof HEARTBEAT_ACTIONS)[number];

const switchesSchema = z.object({
  autoCompaction: z.boolean(),
  compactionThresholdPercent: z.number(),
  autoRetry: z.boolean(),
});
const switchChangeSchema = z.discriminatedUnion("setting", [
  z.object({ setting: z.literal("autoCompaction"), value: z.boolean() }),
  z.object({ setting: z.literal("autoRetry"), value: z.boolean() }),
]);
export type SwitchChange = z.infer<typeof switchChangeSchema>;
const goalControlInput = z.object({ action: z.enum(["pause", "resume", "clear"]) });
const harnessRollbackInput = z.object({ refinementId: z.string().min(1) });
const heartbeatManageInput = z.object({ jobId: z.string(), action: z.enum(HEARTBEAT_ACTIONS) });

const none = z.looseObject({});
/** The calls about one session: one definition, answered by the host per session id and by the server per thread id. */
const sessionCalls = {
  snapshot: { input: none, output: snapshotSchema },
  /** The session's goal (daemon `get_state`), null when none is set: the composer's goal card. */
  goal: { input: none, output: goalSchema.nullable() },
  sessionStats: { input: none, output: sessionStatsSchema },
  systemPrompt: { input: none, output: z.object({ systemPrompt: z.string() }) },
  mcpConnections: { input: none, output: mcpConnectionsSchema },
  goalControl: { input: goalControlInput, output: z.null() },
  harnessRollback: { input: harnessRollbackInput, output: z.null() },
  heartbeatManage: { input: heartbeatManageInput, output: z.null() },
  renameSession: { input: z.object({ title: z.string().min(1) }), output: z.null() },
  /** Cancel the subagent this session is (prime's `cancel_rlm_child`, as the parent's TUI does). */
  cancelSubagent: { input: none, output: z.null() },
} as const;
export type SessionCall = keyof typeof sessionCalls;
export const SESSION_CALLS = Object.keys(sessionCalls) as SessionCall[];
type Scoped<Key extends string> = {
  [K in SessionCall]: {
    input: z.ZodIntersection<z.ZodObject<Record<Key, z.ZodString>>, (typeof sessionCalls)[K]["input"]>;
    output: (typeof sessionCalls)[K]["output"];
  };
};
function scoped<Key extends "sessionId" | "threadId">(key: Key): Scoped<Key> {
  const entries = Object.entries(sessionCalls).map(([method, call]) => [
    method,
    { input: z.intersection(z.object({ [key]: z.string() }), call.input), output: call.output },
  ]);
  return Object.fromEntries(entries) as Scoped<Key>;
}

/** What the host tells the server without being asked: the roster (sessions, their states, spend) changed. */
export const primeHostSignals = { rosterChanged: { payload: z.null() } } as const;

/** Host entry (per machine): answered next to the prime-agent daemon socket. */
export const primePanelContract = defineRpcContract({
  roster: { input: z.null(), output: lineageRosterSchema },
  sessionAction: { input: sessionActionSchema, output: sessionActionResultSchema },
  daemonSwitches: { input: z.null(), output: switchesSchema },
  setDaemonSwitch: { input: switchChangeSchema, output: z.null() },
  /** A hidden fork of another plugin was archived: let its daemon worker go once it is idle and unattached. */
  unloadWorker: { input: z.object({ sessionId: z.string() }), output: z.null() },
  /** The bb threads this machine keeps a link record for (bridge-data/claims), and removal of the records of threads bb no longer has. */
  claimThreads: { input: z.null(), output: z.array(z.string()) },
  forgetClaims: { input: z.object({ threadIds: z.array(z.string()) }), output: z.null() },
  ...scoped("sessionId"),
});
/** The tag of a thread's panel facts (snapshot, goal). */
export const factsTag = (threadId: string): string => `facts:${threadId}`;

/** Server entry (app-facing): resolves a bb thread to its Prime session and host. */
export const primeAppContract = defineRpcContract({
  /** The bb thread of a subagent of this thread, found by the subagent's name; null when it has none (yet). */
  childThread: {
    input: z.object({ threadId: z.string(), name: z.string().min(1) }),
    output: z.object({ threadId: z.string().nullable() }),
  },
  roster: { input: z.null(), output: appRosterSchema, tags: () => ["roster"] },
  bbProjects: {
    input: z.object({ hostId: z.string() }),
    output: z.array(z.object({ projectId: z.string(), name: z.string(), hostId: z.string(), path: z.string() })),
  },
  sessionAction: {
    input: z.intersection(z.object({ hostId: z.string() }), sessionActionSchema),
    output: sessionActionResultSchema,
  },
  openInBb: {
    input: z.object({
      hostId: z.string(),
      sessionId: z.string(),
      sessionFile: z.string(),
      cwd: z.string(),
      title: z.string(),
      /** The bb project to open the thread in; else the folder's own project or the nearest above it. */
      projectId: z.string().optional(),
      /** The session's model (bb's selector string) and thinking level, for the thread's picker. */
      model: z.string().optional(),
      reasoningLevel: z.string().optional(),
      /** Add the folder as a bb project first when none holds it (refused for a home directory). */
      addProject: z.boolean().optional(),
    }),
    output: z.object({ threadId: z.string(), created: z.boolean() }),
  },
  daemonSwitches: {
    input: z.null(),
    output: z.object({
      machines: z.array(z.object({ hostId: z.string(), name: z.string(), switches: switchesSchema })),
    }),
  },
  setDaemonSwitch: { input: z.intersection(z.object({ hostId: z.string() }), switchChangeSchema), output: z.null() },
  ...scoped("threadId"),
  /** The panel facts are read, not pushed: the server notices a change while a window watches them and refreshes the read by this tag. */
  snapshot: { ...scoped("threadId").snapshot, tags: ({ threadId }) => [factsTag(threadId)] },
  goal: { ...scoped("threadId").goal, tags: ({ threadId }) => [factsTag(threadId)] },
});
