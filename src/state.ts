// Prime session state as bb sees it: extension.state payloads (bridge) and the file-backed parts the host entry reads.
import { z } from "zod";
import type { JsonValue, ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

const PLUGIN_ID = "provider-prime";

const optional = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);
export const goalSchema = z.object({
  active: z.boolean(),
  status: z.string(),
  objective: optional(z.string()),
  tokenBudget: optional(z.number()),
  tokensUsed: z.number(),
  timeUsedSeconds: z.number(),
  continuationsUsed: z.number(),
  lastReason: optional(z.string()),
  lastError: optional(z.string()),
});
export const quotaSchema = z.object({
  parked: z.boolean(),
  resumeAt: z.string().nullable(),
  reason: z.string().nullable(),
});
export const heartbeatSchema = z.object({
  id: z.string(),
  status: z.string(),
  label: z.string().nullable(),
  prompt: z.string(),
  schedule: z.string(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  runCount: z.number(),
});
/** The heartbeat's label, else the first line of its prompt (40 characters), else "Heartbeat". */
export function heartbeatName(heartbeat: { label: string | null; prompt: string }): string {
  if (heartbeat.label) return heartbeat.label;
  const line = heartbeat.prompt.trim().split("\n")[0]!.trim();
  if (!line) return "Heartbeat";
  return line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line;
}
export const heartbeatsSchema = z.object({ heartbeats: z.array(heartbeatSchema) });
export const schedulesSchema = z.object({ schedules: z.array(heartbeatSchema) });
/** One agent of the cost tree (the roster's agent id is stable). */
export const usageRowSchema = z.object({
  id: z.string(),
  depth: z.number(),
  label: z.string(),
  status: z.string(),
  model: z.string().nullable(),
  ownTokens: z.number(),
  ownCost: z.number(),
  totalTokens: z.number(),
  totalCost: z.number(),
  contextPercent: z.number().nullable(),
});
export const usageSchema = z.object({ rows: z.array(usageRowSchema) });
export type UsageRow = z.infer<typeof usageRowSchema>;

/** The daemon's goal as the composer card shows it; an idle goal is no goal. */
export function activeGoal(goal: unknown): Goal | null {
  const parsed = goalSchema.safeParse(goal);
  return parsed.success && parsed.data.status !== "idle" ? parsed.data : null;
}
export type Goal = z.infer<typeof goalSchema>;
export type Quota = z.infer<typeof quotaSchema>;

function rawStateDelta(kind: keyof typeof primeExtensionKinds, payload: JsonValue): ThreadDelta {
  return { kind: "extension.state", extensionKind: `${PLUGIN_ID}/${kind}`, payload };
}
const PARKED = /Session parked until (\S+) and will resume automatically/;
/** The daemon's quota park is only visible in auto_retry_end.finalError. */
export function quotaPark(finalError: unknown): Quota | null {
  const match = typeof finalError === "string" ? PARKED.exec(finalError) : null;
  return match ? { parked: true, resumeAt: match[1]!, reason: finalError as string } : null;
}
export function quotaState(quota: Quota | null): ThreadDelta[] {
  const q = quota ?? { parked: false, resumeAt: null, reason: null };
  const resetsAtMs = q.resumeAt ? Date.parse(q.resumeAt) : NaN;
  const status = q.parked ? "blocked" : "allowed";
  return [
    rawStateDelta("quota", q),
    {
      kind: "provider.rateLimits",
      rateLimits: {
        providerId: "prime",
        kind: "unknown",
        status,
        reachedReason: q.reason,
        overageStatus: null,
        overageReason: null,
        windows: q.parked
          ? [
              {
                label: "Provider quota",
                providerKey: null,
                status,
                resetsAtMs: Number.isNaN(resetsAtMs) ? null : resetsAtMs,
              },
            ]
          : [],
      },
    },
  ];
}

const childThreadMetadataSchema = z
  .object({ prime: z.object({ sessionId: z.string().min(1), parentSessionId: z.string().min(1) }).loose() })
  .loose();
export type ChildThreadMetadata = z.infer<typeof childThreadMetadataSchema>["prime"];
/** pluginMetadata of a bb thread bound to a Prime subagent: the child's session selector and its parent's durable session id. */
export function childThreadMetadata(metadata: unknown): ChildThreadMetadata | null {
  const parsed = childThreadMetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data.prime : null;
}

export const harnessSummarySchema = z.object({
  titles: z.record(z.string(), z.array(z.string())),
  refinements: z.number(),
  /** The latest refinements, newest first: what `/refine rollback <id>` takes. */
  recent: z.array(z.object({ id: z.string(), trigger: z.string(), changes: z.number() })),
});
export type HarnessSummary = z.infer<typeof harnessSummarySchema>;
const harnessFile = z
  .object({
    entries: z.record(z.string(), z.record(z.string(), z.object({ title: z.string() }).loose())),
    refinements: z
      .array(
        z.object({ id: z.string(), trigger: z.string().optional(), changes: z.array(z.unknown()).optional() }).loose(),
      )
      .optional(),
  })
  .loose();
/** harness_state.json: entry titles per kind. */
export function harnessSummary(json: unknown): HarnessSummary | null {
  const parsed = harnessFile.safeParse(json);
  if (!parsed.success) return null;
  const titles: Record<string, string[]> = {};
  for (const [kind, byId] of Object.entries(parsed.data.entries))
    titles[kind] = Object.values(byId).map((entry) => entry.title);
  const refinements = parsed.data.refinements ?? [];
  return {
    titles,
    refinements: refinements.length,
    recent: refinements
      .slice(-5)
      .reverse()
      .map((r) => ({ id: r.id, trigger: r.trigger ?? "", changes: r.changes?.length ?? 0 })),
  };
}

const resumeMetadataSchema = z.object({ prime: z.object({ resumeSessionPath: z.string().min(1) }).loose() }).loose();
/** pluginMetadata of a bb thread opened on an existing top-level Prime session: the session file it resumes. */
export function resumeSessionPath(metadata: unknown): string | null {
  const parsed = resumeMetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data.prime.resumeSessionPath : null;
}

/** An SDK call that failed because the bb thread no longer exists (it was deleted while work for it was queued). */
export function threadIsGone(error: unknown): boolean {
  return error instanceof Error && /\b404\b|thread not found/i.test(error.message);
}

/** Whether the bb thread's title names its Prime session: not for a session another client started (opened from the sessions page) or a subagent's. */
export function ownsSessionName(metadata: unknown): boolean {
  return resumeSessionPath(metadata) === null && childThreadMetadata(metadata) === null;
}

/**
 * The one slice of a thread's state the bridge pushes: the quota park, which only an event tells and the composer banner shows.
 * Every other panel fact (cost rows, heartbeats, schedules, harness, goal) is read through plugin RPC, because bb stores each delta as a
 * thread event and the app reloads the message window to catch up with it.
 */
export const primeExtensionKinds = {
  quota: { state: quotaSchema },
} as const;
