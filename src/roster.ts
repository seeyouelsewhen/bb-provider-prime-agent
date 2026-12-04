import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { DaemonClient } from "./bridge/daemon-client.js";
import { cronList, heartbeatList } from "./daemon-schemas.js";
/** One machine's roster per host; a host that failed is reported, not shown as having no sessions. */
export function mergeRosters(hostIds: string[], results: PromiseSettledResult<{ sessions: LineageRow[] }>[]) {
  const sessions: (LineageRow & { hostId: string })[] = [];
  const errors: { hostId: string; message: string }[] = [];
  results.forEach((result, i) => {
    const hostId = hostIds[i]!;
    if (result.status === "fulfilled") sessions.push(...result.value.sessions.map((row) => ({ ...row, hostId })));
    else
      errors.push({
        hostId,
        message: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
  });
  return { sessions, errors };
}

/** bb names the provider-side session "[bb] <title>" (agent-runtime toProviderExternalThreadName) and strips the tag from the names it reads back; the daemon's own views show it. */
export const withoutBbTag = (name: string): string => name.replace(/^\[bb\] /, "");

import type { LineageRow } from "./panel-contract.js";
import { type heartbeatSchema, type UsageRow } from "./state.js";

/** Rows name their model as `{modelId}` or as a model record with an `id`. */
const modelName = (model?: { modelId?: string; id?: string } | null) => model?.modelId ?? model?.id ?? null;
const usageTotals = z.object({ inputTokens: z.number(), outputTokens: z.number(), cost: z.number() });
const rosterRow = z.object({
  agentId: z.string(),
  status: z.string().optional(),
  /** queued / recovering / failed: set only for an exceptional state. */
  statusLabel: z.string().optional(),
  summary: z
    .object({
      sessionId: z.string().optional(),
      sessionName: z.string().nullable().optional(),
      workerState: z.string().optional(),
      isQuotaParked: z.boolean().optional(),
      firstMessage: z.string().nullable().optional(),
      sessionFile: z.string().optional(),
      cwd: z.string().optional(),
      activity: z.string().optional(),
      hasRunningSubagents: z.boolean().optional(),
      pendingBackgroundCompletions: z.number().optional(),
      sessionActions: z.object({ queuedCount: z.number().optional() }).loose().optional(),
      parentSessionId: z.string().nullable().optional(),
      rlmChildId: z.string().nullable().optional(),
      toolUseCount: z.number().optional(),
      model: z
        .object({ modelId: z.string().optional(), id: z.string().optional(), provider: z.string().optional() })
        .loose()
        .nullable()
        .optional(),
      usage: usageTotals.optional(),
      totalUsage: usageTotals.optional(),
    })
    .loose(),
});
type RosterRow = z.infer<typeof rosterRow>;

type Job = z.infer<typeof heartbeatList>["heartbeats"][number]["job"];
const jobRow = (job: Job): z.infer<typeof heartbeatSchema> => ({
  id: job.id,
  status: job.status,
  label: job.label ?? null,
  prompt: job.prompt,
  schedule: job.schedule.expression,
  nextRunAt: job.nextRunAt ?? null,
  lastRunAt: job.lastRunAt ?? null,
  runCount: job.runCount,
});
/** `heartbeats_list` rows as the panel and the extension state show them. */
export function heartbeatRows(list: z.infer<typeof heartbeatList> | null): z.infer<typeof heartbeatSchema>[] {
  return (list?.heartbeats ?? []).map(({ job }) => jobRow(job));
}
/** The session's scheduled jobs (`prime-agent schedule`): the `cron_list` rows that are not its heartbeats. */
export function scheduleRows(list: z.infer<typeof cronList> | null): z.infer<typeof heartbeatSchema>[] {
  return (list?.jobs ?? []).filter((job) => job.source !== "rlm_heartbeat").map(jobRow);
}

/** The daemon's live agent roster (roster_subscribe snapshot, then roster_update pushes), as the TUI keeps it for its activity dock and cost. */
export class AgentRoster {
  private rows = new Map<string, RosterRow>();
  private listeners = new Set<() => void>();
  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }
  /** Called when a row appeared or went (or the whole roster was replaced), not when one only changed. */
  onStructure(listener: () => void): void {
    this.structureListeners.add(listener);
  }
  private structureListeners = new Set<() => void>();
  private apply(changed: unknown, removed: unknown, resync: boolean): void {
    const before = new Set(this.rows.keys());
    if (resync) this.rows.clear();
    for (const raw of Array.isArray(changed) ? changed : []) {
      const row = rosterRow.safeParse(raw);
      if (row.success) this.rows.set(row.data.agentId, row.data);
    }
    for (const id of Array.isArray(removed) ? removed : []) this.rows.delete(String(id));
    if (resync || this.rows.size !== before.size || [...this.rows.keys()].some((id) => !before.has(id)))
      for (const listener of this.structureListeners) listener();
    for (const listener of this.listeners) listener();
  }
  /** Subscribes now and again after every daemon reconnect (the subscription belongs to the connection). */
  async track(daemon: DaemonClient): Promise<void> {
    const subscribe = async () => {
      const data = z.object({ roster: z.array(z.unknown()) }).parse(await daemon.request({ type: "roster_subscribe" }));
      this.apply(data.roster, [], true);
    };
    daemon.onFrame((frame) => {
      if (frame.type === "roster_update") this.apply(frame.changed, frame.removed, frame.resync === true);
    });
    daemon.onReconnect(() => void subscribe().catch(() => undefined));
    await subscribe();
  }
  rowOf(sessionId: string): RosterRow | undefined {
    for (const row of this.rows.values()) if (row.summary.sessionId === sessionId) return row;
  }
  /** What the roster knows of one subagent, by its rlm child id. */
  child(
    rlmChildId: string,
  ): { sessionId?: string; toolUseCount: number | null; model: string | null; working: boolean } | undefined {
    for (const { summary, status } of this.rows.values())
      if (summary.rlmChildId === rlmChildId)
        return {
          // What the daemon itself counts as unsettled for a subagent (child_busy_flags): running, or still owed background work or queued input, or running subagents of its own.
          working:
            status === "running" ||
            summary.hasRunningSubagents === true ||
            (summary.pendingBackgroundCompletions ?? 0) > 0 ||
            (summary.sessionActions?.queuedCount ?? 0) > 0,
          sessionId: summary.sessionId,
          toolUseCount: summary.toolUseCount ?? null,
          model: modelName(summary.model),
        };
  }
  private descendants(sessionId: string): { row: RosterRow; depth: number }[] {
    const out: { row: RosterRow; depth: number }[] = [];
    const walk = (parent: string, depth: number) => {
      for (const row of this.rows.values()) {
        if (row.summary.parentSessionId !== parent || !row.summary.sessionId) continue;
        out.push({ row, depth });
        walk(row.summary.sessionId, depth + 1);
      }
    };
    walk(sessionId, 1);
    return out;
  }
  /** The cost tree of a session, depth first. Tokens are input plus output, which is what get_context_tree reports (input counts cache reads and writes). `context` is the attached agents' context share, by session id; `failed` names a subagent's error or cancelled status, which the roster lacks. */
  usageRows(
    sessionId: string,
    context: (agentSessionId: string) => number | null,
    failed: (rlmChildId: string) => string | undefined = () => undefined,
  ): UsageRow[] {
    const root = this.rowOf(sessionId);
    if (!root) return [];
    const toRow = (row: RosterRow, depth: number): UsageRow => {
      const own = row.summary.usage;
      const total = row.summary.totalUsage ?? own;
      return {
        id: row.agentId,
        depth,
        label: withoutBbTag(row.summary.sessionName || row.summary.sessionId || row.agentId),
        status: (row.summary.rlmChildId && failed(row.summary.rlmChildId)) || (row.status ?? "unknown"),
        model: modelName(row.summary.model),
        ownTokens: (own?.inputTokens ?? 0) + (own?.outputTokens ?? 0),
        ownCost: own?.cost ?? 0,
        totalTokens: (total?.inputTokens ?? 0) + (total?.outputTokens ?? 0),
        totalCost: total?.cost ?? 0,
        contextPercent: row.summary.sessionId ? context(row.summary.sessionId) : null,
      };
    };
    return [toRow(root, 0), ...this.descendants(sessionId).map(({ row, depth }) => toRow(row, depth))];
  }
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}
/** The harness file of one session, which the daemon writes next to its session file and never announces. */
export async function readHarnessFile(sessionFile: string, sessionId: string): Promise<unknown> {
  return readJson(join(dirname(dirname(sessionFile)), "session-artifacts", sessionId, "harness", "harness_state.json"));
}
