import { describe, expect, it } from "vitest";
import { stopBackgroundTask } from "../src/bridge/background-task.js";
import type { DaemonClient } from "../src/bridge/daemon-client.js";

function fakeDaemon(shells: unknown[]) {
  const commands: Record<string, unknown>[] = [];
  const daemon = {
    request: async (command: Record<string, unknown>) => {
      commands.push(command);
      return command.type === "list_kernel_bash" ? { activities: shells } : {};
    },
  } as unknown as DaemonClient;
  return { daemon, commands };
}
const shell = (id: string, pid: number, status: string) => ({
  id,
  pid,
  command: "sleep 100",
  startedAt: "2026-12-03T10:00:00Z",
  status,
});

describe("stopping a background task from bb", () => {
  it("kills the running kernel shell with that pid by its activity id", async () => {
    const { daemon, commands } = fakeDaemon([
      shell("old", 7, "finished"),
      shell("act-1", 7, "running"),
      shell("act-2", 8, "running"),
    ]);
    await stopBackgroundTask(daemon, "live-1", "shell:7");
    expect(commands.at(-1)).toEqual({ type: "kill_kernel_bash", activeSessionId: "live-1", activityId: "act-1" });
  });
  it("does nothing for a shell that already finished", async () => {
    const { daemon, commands } = fakeDaemon([shell("act-1", 7, "finished")]);
    await stopBackgroundTask(daemon, "live-1", "shell:7");
    expect(commands.map((c) => c.type)).toEqual(["list_kernel_bash"]);
  });
  it("aborts the parked background cell", async () => {
    const { daemon, commands } = fakeDaemon([]);
    await stopBackgroundTask(daemon, "live-1", "cell:abc");
    expect(commands).toEqual([{ type: "abort", activeSessionId: "live-1", scope: "background_cell" }]);
  });
  it("rejects an unknown task kind", async () => {
    await expect(stopBackgroundTask(fakeDaemon([]).daemon, "live-1", "agent:1")).rejects.toThrow(
      /Unknown background task/,
    );
  });
});
