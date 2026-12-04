import { z } from "zod";
import type { DaemonClient } from "./daemon-client.js";
import type { PrimeEvent } from "../events.js";

const stats = z
  .object({
    tokens: z.object({
      input: z.number(),
      output: z.number(),
      cacheRead: z.number(),
      cacheWrite: z.number(),
      total: z.number(),
    }),
    cost: z.number(),
  })
  .loose();

/** What the session has used since it began, so a thread attached to it later counts everything and not only the turns it saw. Empty when the session has used nothing. */
export async function usageBaseline(
  daemon: Pick<DaemonClient, "request">,
  activeSessionId: string,
): Promise<PrimeEvent[]> {
  const parsed = stats.safeParse(
    await daemon.request({ type: "get_session_stats", activeSessionId }).catch(() => null),
  );
  if (!parsed.success || parsed.data.tokens.total === 0) return [];
  const { tokens, cost } = parsed.data;
  return [
    {
      type: "usage.baseline",
      usage: {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheWrite: tokens.cacheWrite,
        totalTokens: tokens.total,
      },
      cost,
    },
  ];
}
