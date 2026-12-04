// Prime's facts in bb's own Info tab (session, cost, MCP, harness, heartbeats, subagents), and the system prompt as an action tab.
import { toast } from "sonner";
import {
  experimental_DetailRow as DetailRow,
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_SourceCode as SourceCode,
  experimental_THREAD_INFO_SECTION_GROUPS,
  experimental_useAppPanel,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { heartbeatName } from "../state.js";
import { money, relativeTime, shortId } from "./format.js";
import { IconButton } from "./primitives.js";
import { act, useCall, useSessionFacts } from "./pushed.js";
import { useRead } from "./rpc.js";

export const SESSION_GROUP = experimental_THREAD_INFO_SECTION_GROUPS.related;
/** A button that sits in a detail row like the plain values beside it. */
const VALUE_BUTTON = "h-auto justify-start p-0 text-xs font-normal hover:bg-transparent hover:underline";
const PROMPT_TAB = { id: "prime-system-prompt", context: { kind: "thread" }, availability: "action" } as const;
const HARNESS_TAB = { id: "prime-harness", context: { kind: "thread" }, availability: "action" } as const;

/** Session id, system prompt, cost with subagents, MCP connections and harness: the rows of the details block. */
export function SessionRows({ threadId }: ExperimentalThreadInfoProps) {
  const { isPrime, usage, harness } = useSessionFacts(threadId);
  const panel = experimental_useAppPanel();
  const stats = useRead("sessionStats", { threadId }, { enabled: isPrime });
  const mcp = useRead("mcpConnections", { threadId }, { enabled: isPrime });
  if (!isPrime || !stats.data) return null;
  const { sessionId, sessionFile } = stats.data;
  const connected = mcp.data?.connected ?? [];
  const cost = usage[0]?.totalCost;
  const entries = harness ? Object.values(harness.titles).reduce((n, titles) => n + titles.length, 0) : 0;
  return (
    <>
      <DetailRow label="Session" icon="Hash">
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate font-mono text-xs" title={sessionFile}>
            {shortId(sessionId)}
          </span>
          <IconButton
            label="Copy session id"
            icon="Copy"
            onClick={() => void navigator.clipboard.writeText(sessionId).then(() => toast.success("Session id copied"))}
          />
        </span>
      </DetailRow>
      <DetailRow label="Prompt" icon="FileText">
        <Button
          type="button"
          variant="ghost"
          className={VALUE_BUTTON}
          onClick={() => panel.openTab({ tab: PROMPT_TAB, params: null })}
        >
          View
        </Button>
      </DetailRow>
      {cost !== undefined && (
        <DetailRow label="Cost" icon="DollarSign">
          <span className="text-xs tabular-nums">
            {money(cost)}
            {usage.length > 1 ? " incl. subagents" : ""}
          </span>
        </DetailRow>
      )}
      {connected.length > 0 && (
        <DetailRow label="MCP" icon="Plug">
          <span className="truncate text-xs" title={connected.map((c) => c.label).join(", ")}>
            {connected.length} connected
          </span>
        </DetailRow>
      )}
      {harness && (entries > 0 || harness.refinements > 0) && (
        <DetailRow label="Harness" icon="Brain">
          <Button
            type="button"
            variant="ghost"
            className={VALUE_BUTTON}
            onClick={() => panel.openTab({ tab: HARNESS_TAB, params: null })}
          >
            {entries} {entries === 1 ? "entry" : "entries"} · {harness.refinements}{" "}
            {harness.refinements === 1 ? "refinement" : "refinements"}
          </Button>
        </DetailRow>
      )}
    </>
  );
}

/** The session's scheduled jobs (`prime-agent schedule`), read only. Hidden without any. */
export function SchedulesInfo({ threadId }: ExperimentalThreadInfoProps) {
  const { isPrime, schedules } = useSessionFacts(threadId);
  if (!isPrime || !schedules.length) return null;
  return (
    <InfoSection label="Schedules" count={schedules.length}>
      <InfoList
        items={schedules}
        getKey={(j) => j.id}
        renderItem={(j) => (
          <InfoListRow
            leading={<Icon name="Calendar" className="size-3" />}
            name={heartbeatName(j)}
            title={j.prompt}
            context={j.schedule}
            trailing={
              <span className="text-2xs tabular-nums text-subtle-foreground">
                {j.status === "active" ? `next ${relativeTime(j.nextRunAt)}` : j.status}
              </span>
            }
          />
        )}
      />
    </InfoSection>
  );
}

/** The session's heartbeats, each with a pause switch. Hidden without any. */
export function HeartbeatsInfo({ threadId }: ExperimentalThreadInfoProps) {
  const { isPrime, heartbeats, refresh } = useSessionFacts(threadId);
  const rpc = useCall();
  if (!isPrime || !heartbeats.length) return null;
  const toggle = (jobId: string, paused: boolean) =>
    act(`${paused ? "resume" : "pause"} the heartbeat`, () =>
      rpc.call("heartbeatManage", { threadId, jobId, action: paused ? "resume" : "pause" }),
    ).then(refresh);
  return (
    <InfoSection label="Heartbeats" count={heartbeats.length}>
      <InfoList
        items={heartbeats}
        getKey={(h) => h.id}
        renderItem={(h) => {
          const paused = h.status === "paused";
          return (
            <InfoListRow
              leading={<Icon name="Clock" className="size-3" />}
              name={heartbeatName(h)}
              title={h.prompt}
              context={h.schedule}
              trailing={
                <span className="flex items-center gap-2">
                  <span className="text-2xs tabular-nums text-subtle-foreground">
                    {paused ? "paused" : `next ${relativeTime(h.nextRunAt)}`}
                  </span>
                  <Switch
                    checked={!paused}
                    aria-label={`${paused ? "Resume" : "Pause"} ${heartbeatName(h)}`}
                    onCheckedChange={() => void toggle(h.id, paused)}
                  />
                </span>
              }
            />
          );
        }}
      />
    </InfoSection>
  );
}

/** The assembled system prompt, in bb's source viewer. */
export function SystemPromptTab({ threadId }: { threadId: string }) {
  const prompt = useRead("systemPrompt", { threadId });
  if (!prompt.data && !prompt.error)
    return <p className="p-4 text-xs text-subtle-foreground">Loading the system prompt…</p>;
  if (prompt.error && !prompt.data)
    return (
      <p role="alert" className="m-4 text-xs text-destructive-text">
        Couldn&apos;t load the system prompt.
      </p>
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <SourceCode
          content={prompt.data?.systemPrompt ?? ""}
          path="system-prompt.md"
          overflow="wrap"
          className="h-full"
        />
      </div>
    </div>
  );
}
