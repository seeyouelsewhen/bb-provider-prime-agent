import { z } from "zod";

const thread = z
  .object({ thread: z.object({ archivedAt: z.number().nullable(), deletedAt: z.number().nullable() }).loose() })
  .loose();
const move = z.object({ move: z.unknown().nullable() }).loose();

/**
 * Whether a stop that reaches the provider is the user's Stop button. bb marks a thread archived or deleted before it stops it,
 * and stops every running thread to move its server; neither is a wish to stop the session. Throws when the answers are malformed.
 */
export function stopIntent(showThread: unknown, serverMoveStatus: unknown): "live" | "gone" | "deleted" {
  const { thread: t } = thread.parse(showThread);
  if (t.deletedAt !== null) return "deleted";
  if (t.archivedAt !== null) return "gone";
  return move.parse(serverMoveStatus).move === null ? "live" : "gone";
}
