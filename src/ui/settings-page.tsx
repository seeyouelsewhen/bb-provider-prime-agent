// Settings > Prime: two of prime-agent's own switches. They live in prime's settings, so one change applies to every Prime session.
import { toast } from "sonner";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { SettingsList, SettingsListItem, SettingsListMessage } from "../../components/ui/settings-section";
import { Switch } from "../../components/ui/switch";
import type { primeAppContract, SwitchChange } from "../panel-contract.js";
import { ErrorCard, SectionSkeleton } from "./primitives.js";
import { useRead } from "./rpc.js";

export function PrimeSettings() {
  const rpc = useRpc<typeof primeAppContract>();
  const read = useRead("daemonSwitches", null);
  const change = async (hostId: string, what: string, next: SwitchChange) => {
    try {
      await rpc.call("setDaemonSwitch", { hostId, ...next });
      toast.success(`${what} updated`);
    } catch (e) {
      toast.error(`Couldn't change ${what.toLowerCase()}`, { description: e instanceof Error ? e.message : String(e) });
    }
    read.reload();
  };
  if (read.error && !read.data) return <ErrorCard what="Prime settings" onRetry={read.reload} />;
  if (!read.data) return <SectionSkeleton />;
  const { machines } = read.data;
  if (!machines.length)
    return (
      <SettingsList>
        <SettingsListMessage>
          No machine with prime-agent answered. Start prime-agent on a machine to change its settings.
        </SettingsListMessage>
      </SettingsList>
    );
  return (
    <div className="space-y-5">
      {machines.map(({ hostId, name, switches }) => (
        <SettingsList
          key={hostId}
          title={machines.length > 1 ? name : undefined}
          description="Applies to all Prime sessions on this machine, including the Prime TUI and CLI."
        >
          <SettingsListItem
            title="Auto-compaction"
            description={`Compact the context automatically at ${switches.compactionThresholdPercent}% of the model's window.`}
            control={
              <Switch
                checked={switches.autoCompaction}
                aria-label="Auto-compaction"
                onCheckedChange={(value) =>
                  void change(hostId, "Auto-compaction", { setting: "autoCompaction", value })
                }
              />
            }
          />
          <SettingsListItem
            title="Auto-retry"
            description="Retry a failed provider request before giving up."
            control={
              <Switch
                checked={switches.autoRetry}
                aria-label="Auto-retry"
                onCheckedChange={(value) => void change(hostId, "Auto-retry", { setting: "autoRetry", value })}
              />
            }
          />
        </SettingsList>
      ))}
    </div>
  );
}
