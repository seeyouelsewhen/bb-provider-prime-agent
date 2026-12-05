// Daemon reply shapes (protocol 7) shared by the bridge, the host entry and the event adapter.
import { z } from "zod";

/** SessionSummary (pa-daemon types.rs), the fields read here. `create`/`get_state` answer it; `list` rows carry it. */
export const sessionSummary = z
  .object({
    activeSessionId: z.string().min(1),
    sessionId: z.string().min(1),
    sessionFile: z.string().optional(),
    sessionName: z.string().nullable().optional(),
    lifecycle: z.string().optional(),
    activity: z.string().optional(),
    workerState: z.string().optional(),
    firstMessage: z.string().nullable().optional(),
    isQuotaParked: z.boolean().optional(),
    toolUseCount: z.number().optional(),
    parentActiveSessionId: z.string().nullable().optional(),
    parentSessionPath: z.string().nullable().optional(),
    rlmChildId: z.string().nullable().optional(),
    thinkingLevel: z.string().optional(),
    rlmDepth: z.number().optional(),
    runtimeKind: z.string().optional(),
    decisionChild: z.boolean().optional(),
    attachedClients: z.number().optional(),
    isStreaming: z.boolean().optional(),
    isRunningTools: z.boolean().optional(),
    isCompacting: z.boolean().optional(),
    hasRunningSubagents: z.boolean().optional(),
    usage: z.object({ cost: z.number().optional() }).loose().optional(),
    modified: z.string().optional(),
    lastActivityAt: z.string().optional(),
    created: z.string().optional(),
    messageCount: z.number().optional(),
    cwd: z.string().optional(),
    totalUsage: z.object({ cost: z.number().optional() }).loose().optional(),
    model: z.object({ id: z.string(), provider: z.string() }).loose().nullable().optional(),
  })
  .loose();
export type SessionSummary = z.infer<typeof sessionSummary>;
export const sessionList = z.object({ sessions: z.array(sessionSummary) });
/** A session that owns a file: what a bb thread attaches to. */
export const sessionInfo = sessionSummary.extend({ sessionFile: z.string().min(1) });
export type SessionInfo = z.infer<typeof sessionInfo>;

// `tokens` is null right after a compaction, until the next response reports usage.
const contextUsage = z.object({ tokens: z.number().nullable(), contextWindow: z.number() }).loose();
const attachState = z
  .object({
    isStreaming: z.boolean(),
    model: z.object({ id: z.string(), provider: z.string() }).loose().nullable().optional(),
    thinkingLevel: z.string().optional(),
    serviceTier: z.string().nullish(),
    contextUsage: contextUsage.nullable().optional(),
    goal: z.unknown().optional(),
    sessionName: z.string().nullable().optional(),
    modelFallbackMessage: z.string().optional(),
    attachedClients: z.number().optional(),
    isQuotaParked: z.boolean().optional(),
  })
  .loose();
export type AttachState = z.infer<typeof attachState>;
const transcriptMessage = z
  .object({
    role: z.string(),
    content: z
      .union([
        z.string(),
        z.array(
          z
            .object({
              type: z.string(),
              text: z.string().optional(),
              thinking: z.string().optional(),
              id: z.string().optional(),
              name: z.string().optional(),
              arguments: z.unknown().optional(),
            })
            .loose(),
        ),
      ])
      .optional()
      // Custom rows (inbox notices, agent messages) carry string content.
      .catch(undefined),
    toolCallId: z.string().optional(),
    customType: z.string().optional(),
    summary: z.string().optional(),
    tokensBefore: z.number().optional(),
    display: z.boolean().optional(),
    details: z.record(z.string(), z.unknown()).optional().catch(undefined),
  })
  .loose();
export type TranscriptMessage = z.infer<typeof transcriptMessage>;
export const attachInfo = z
  .object({
    activeSessionId: z.string(),
    snapshot: z
      .object({
        state: attachState,
        summary: z
          .object({
            sessionName: z.string().nullable().optional(),
            modelFallbackMessage: z.string().nullable().optional(),
            attachedClients: z.number().optional(),
            isQuotaParked: z.boolean().optional(),
          })
          .loose()
          .optional(),
        messages: z.array(transcriptMessage).optional(),
        lastEventSequence: z.number().optional(),
      })
      .loose()
      // The session facts the adapter reports at attach live in the summary; the adapter reads one state.
      .transform(({ summary, ...snapshot }) => ({
        ...snapshot,
        state: {
          ...snapshot.state,
          sessionName: snapshot.state.sessionName ?? summary?.sessionName,
          ...(summary?.modelFallbackMessage ? { modelFallbackMessage: summary.modelFallbackMessage } : {}),
          ...(summary?.attachedClients === undefined ? {} : { attachedClients: summary.attachedClients }),
          ...(summary?.isQuotaParked === undefined ? {} : { isQuotaParked: summary.isQuotaParked }),
        },
      })),
  })
  .loose();
export const connectionState = z
  .object({
    goal: z.unknown().optional(),
    contextUsage: contextUsage.nullable().optional(),
    sessionActions: z.unknown().optional(),
  })
  .loose();
export const kernelShells = z.object({
  activities: z.array(
    z
      .object({ id: z.string(), pid: z.number(), command: z.string(), startedAt: z.string(), status: z.string() })
      .loose(),
  ),
});

/** RlmChildAgentSnapshot (rlm_children.rs snapshot_value): `id` is the rlm child id, `activeSessionId` the child's spawn-time session. */
export const childSnapshot = z
  .object({
    id: z.string(),
    activeSessionId: z.string(),
    sessionName: z.string().nullable().optional(),
    label: z.string().nullable().optional(),
    status: z.string(),
    durationMs: z.number().optional(),
    model: z.string().nullable().optional(),
    answerPreview: z.string().nullable().optional(),
    progressNote: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .loose();
export type ChildSnapshot = z.infer<typeof childSnapshot>;
export const childList = z.object({ children: z.array(childSnapshot) }).loose();

export const entryIds = z.object({ messages: z.array(z.object({ id: z.string() }).loose()) }).loose();
export const modelList = z
  .object({
    models: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          provider: z.string(),
          api: z.string(),
          reasoning: z.boolean(),
          thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
          input: z.array(z.string()).optional(),
          cost: z.object({ input: z.number(), output: z.number() }).loose().optional(),
          contextWindow: z.number().optional(),
        })
        .loose(),
    ),
  })
  .loose();
export type ModelEntry = z.infer<typeof modelList>["models"][number];
export const commandList = z
  .object({
    commands: z.array(
      z
        .object({
          name: z.string(),
          description: z.string().optional(),
          argumentHint: z.string().optional(),
          sourceInfo: z.object({ path: z.string().optional(), source: z.string().optional() }).loose().optional(),
        })
        .loose(),
    ),
  })
  .loose();
/** `cron_list` rows of one session: its heartbeats (`source: "rlm_heartbeat"`) and its schedules. */
export const cronList = z
  .object({
    jobs: z.array(
      z
        .object({
          id: z.string(),
          status: z.string(),
          source: z.string().nullable().optional(),
          label: z.string().nullable().optional(),
          prompt: z.string(),
          schedule: z.object({ expression: z.string() }).loose(),
          nextRunAt: z.string().nullable().optional(),
          lastRunAt: z.string().nullable().optional(),
          runCount: z.number(),
        })
        .loose(),
    ),
  })
  .loose();
export const heartbeatList = z
  .object({
    heartbeats: z.array(
      z
        .object({
          job: z
            .object({
              id: z.string(),
              status: z.string(),
              sessionId: z.string().optional(),
              activeSessionId: z.string().optional(),
              label: z.string().nullable().optional(),
              prompt: z.string(),
              schedule: z.object({ expression: z.string() }).loose(),
              nextRunAt: z.string().nullable().optional(),
              lastRunAt: z.string().nullable().optional(),
              runCount: z.number(),
            })
            .loose(),
        })
        .loose(),
    ),
  })
  .loose();
