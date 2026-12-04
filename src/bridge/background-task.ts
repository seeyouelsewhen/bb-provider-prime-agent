import type { DaemonClient } from "./daemon-client.js";
import { kernelShells } from "../daemon-schemas.js";

/** Stops what a bb background task row stands for: `shell:<pid>` is a kernel shell, `cell:<id>` a parked background cell. */
export async function stopBackgroundTask(
  daemon: DaemonClient,
  activeSessionId: string,
  familyId: string,
): Promise<void> {
  const [kind, id = ""] = familyId.split(":");
  if (kind === "cell") {
    await daemon.request({ type: "abort", activeSessionId, scope: "background_cell" });
    return;
  }
  if (kind !== "shell") throw new Error(`Unknown background task ${familyId}`);
  const { activities } = kernelShells.parse(await daemon.request({ type: "list_kernel_bash", activeSessionId }));
  const shell = activities.find((a) => String(a.pid) === id && a.status === "running");
  if (!shell) return;
  await daemon.request({ type: "kill_kernel_bash", activeSessionId, activityId: shell.id });
}
