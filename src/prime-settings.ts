import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** The knobs prime-agent keeps in its global settings.json and applies to every session, the TUI and the CLI. */
export interface PrimeSettings {
  autoCompaction: boolean;
  /** Percent of the context window at which automatic compaction runs. */
  compactionThresholdPercent: number;
  autoRetry: boolean;
}

/** prime-agent's own defaults for a key the file does not carry. */
const DEFAULTS: PrimeSettings = {
  autoCompaction: true,
  compactionThresholdPercent: 95,
  autoRetry: true,
};

const file = z
  .object({
    compaction: z.object({ enabled: z.boolean(), thresholdPercent: z.number().min(1).max(100) }).partial(),
    retry: z.object({ enabled: z.boolean() }).partial(),
  })
  .partial();

/** Reads the global settings file; the daemon writes its set_* switches there, so this is what every session sees. */
export async function readPrimeSettings(agentDir = join(homedir(), ".prime", "agent")): Promise<PrimeSettings> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  } catch {
    return DEFAULTS;
  }
  const parsed = file.loose().safeParse(raw);
  if (!parsed.success) return DEFAULTS;
  const f = parsed.data;
  return {
    autoCompaction: f.compaction?.enabled ?? DEFAULTS.autoCompaction,
    compactionThresholdPercent: f.compaction?.thresholdPercent ?? DEFAULTS.compactionThresholdPercent,
    autoRetry: f.retry?.enabled ?? DEFAULTS.autoRetry,
  };
}
