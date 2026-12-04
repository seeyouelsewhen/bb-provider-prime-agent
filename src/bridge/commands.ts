// Portions adapted from bb. MIT; see NOTICE.
import { z } from "zod";
import {
  bridgeRequestEnvelopeSchema,
  initializeParamsSchema,
  modelListParamsSchema,
  commandListParamsSchema,
  providerMaintenanceParamsSchema,
  providerInstallationStatusParamsSchema,
  providerInstallationRunParamsSchema,
  skillsConfigureParamsSchema,
  threadStartParamsSchema,
  threadResumeParamsSchema,
  threadStopParamsSchema,
  threadBackgroundTaskStopParamsSchema,
  threadForkParamsSchema,
  threadNameSetParamsSchema,
  threadArchiveParamsSchema,
  threadUnarchiveParamsSchema,
  threadDiscardParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";

const commandSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("initialize"), params: initializeParamsSchema }),
  z.object({ method: z.literal("provider/health"), params: providerMaintenanceParamsSchema }),
  z.object({ method: z.literal("provider/usage"), params: providerMaintenanceParamsSchema }),
  z.object({ method: z.literal("provider/installation/status"), params: providerInstallationStatusParamsSchema }),
  z.object({ method: z.literal("provider/installation/run"), params: providerInstallationRunParamsSchema }),
  z.object({ method: z.literal("model/list"), params: modelListParamsSchema }),
  z.object({ method: z.literal("commands/list"), params: commandListParamsSchema }),
  z.object({ method: z.literal("skills/configure"), params: skillsConfigureParamsSchema }),
  z.object({ method: z.literal("thread/start"), params: threadStartParamsSchema }),
  z.object({ method: z.literal("thread/resume"), params: threadResumeParamsSchema }),
  z.object({ method: z.literal("thread/stop"), params: threadStopParamsSchema }),
  z.object({ method: z.literal("thread/backgroundTask/stop"), params: threadBackgroundTaskStopParamsSchema }),
  z.object({ method: z.literal("thread/fork"), params: threadForkParamsSchema }),
  z.object({ method: z.literal("thread/name/set"), params: threadNameSetParamsSchema }),
  z.object({ method: z.literal("thread/archive"), params: threadArchiveParamsSchema }),
  z.object({ method: z.literal("thread/unarchive"), params: threadUnarchiveParamsSchema }),
  z.object({ method: z.literal("thread/discard"), params: threadDiscardParamsSchema }),
  z.object({ method: z.literal("turn/start"), params: turnStartParamsSchema }),
  z.object({ method: z.literal("turn/steer"), params: turnSteerParamsSchema }),
]);
const methods = new Set<string>(commandSchema.options.map((schema) => schema.shape.method.value));
export type Request = z.infer<typeof commandSchema> & { id: string | number };
export type ThreadRequest = Extract<Request, { params: { threadId: string } }>;
export function decodePrimeBridgeRequest(raw: unknown) {
  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { kind: "ignored" } as const;
  const command = commandSchema.safeParse({
    method: envelope.data.method,
    params: envelope.data.params ?? {},
  });
  if (command.success)
    return {
      kind: "request",
      request: { ...command.data, id: envelope.data.id },
    } as const;
  return {
    kind: methods.has(envelope.data.method) ? "invalid-params" : "unknown-method",
    id: envelope.data.id,
  } as const;
}
