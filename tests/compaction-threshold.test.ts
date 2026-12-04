import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPrimeSettings } from "../src/prime-settings.js";

const dirWith = (settings?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "prime-settings-"));
  if (settings !== undefined) writeFileSync(join(dir, "settings.json"), settings);
  return dir;
};
const read = async (settings?: string) => {
  const dir = dirWith(settings);
  try {
    return await readPrimeSettings(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
};

describe("readPrimeSettings", () => {
  it("reads the persisted switches from settings.json", async () => {
    expect(await read('{"compaction":{"enabled":false,"thresholdPercent":80},"retry":{"enabled":false}}')).toEqual({
      autoCompaction: false,
      compactionThresholdPercent: 80,
      autoRetry: false,
    });
  });
  it("falls back to prime-agent's defaults without a file, without a key, or with an invalid file", async () => {
    const defaults = {
      autoCompaction: true,
      compactionThresholdPercent: 95,
      autoRetry: true,
    };
    for (const settings of [undefined, "{}", "not json", '{"compaction":{"thresholdPercent":250}}'])
      expect(await read(settings)).toEqual(defaults);
  });
});
