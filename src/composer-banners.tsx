// Composer banners above a Prime thread's input: the goal card and the quota-park line.
import {
  experimental_CollapsibleStackCard as CollapsibleStackCard,
  experimental_Icon as Icon,
  experimental_useThread,
  experimental_useThreadExtensionState,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button";
import type { primeAppContract } from "./panel-contract.js";
import { quotaSchema, type Goal } from "./state.js";
import { useRead } from "./ui/rpc.js";
import { duration } from "./ui/format.js";

const title = (goal: Goal) =>
  [
    goal.status === "active" ? "Goal" : `Goal ${goal.status.replace(/_/g, " ")}`,
    goal.tokensUsed > 0 ? `${goal.tokensUsed.toLocaleString()} tokens` : undefined,
    duration(goal.timeUsedSeconds * 1000),
  ]
    .filter(Boolean)
    .join(" · ");

function GoalCard({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof primeAppContract>();
  const read = useRead("goal", { threadId });
  const goal = read.data ?? null;
  if (!goal) return null;
  const control = (action: "pause" | "resume" | "clear") =>
    rpc.call("goalControl", { threadId, action }).finally(() => read.reload());
  return (
    <CollapsibleStackCard
      label="Goal"
      title={title(goal)}
      icon="Target"
      isActive={goal.status === "active"}
      dismiss={{
        label: "Clear Goal",
        failureMessage: "Could not clear the goal",
        onDismiss: () => control("clear").then(() => undefined),
      }}
    >
      <div className="space-y-2 px-3 pb-2.5 pt-2">
        <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
          {goal.objective ?? "No objective set."}
        </p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Icon name="Zap" className="size-3" />
            {goal.tokensUsed.toLocaleString()}
            {goal.tokenBudget ? ` / ${goal.tokenBudget.toLocaleString()}` : ""} tokens
          </span>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Icon name="Clock" className="size-3" />
            {duration(goal.timeUsedSeconds * 1000)}
          </span>
        </div>
        {goal.status !== "active" && goal.lastReason && (
          <p className="text-xs text-subtle-foreground">{goal.lastReason}</p>
        )}
        {goal.lastError && (
          <p
            role="alert"
            className="rounded-md border border-destructive/20 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive-text"
          >
            {goal.lastError}
          </p>
        )}
        {(goal.status === "active" || goal.status === "paused") && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void control(goal.status === "active" ? "pause" : "resume")}
          >
            <Icon name={goal.status === "active" ? "Pause" : "Play"} className="size-3.5" />
            {goal.status === "active" ? "Pause" : "Resume"}
          </Button>
        )}
      </div>
    </CollapsibleStackCard>
  );
}

function QuotaLine({ threadId }: { threadId: string }) {
  const state = quotaSchema.safeParse(experimental_useThreadExtensionState(threadId, "quota"));
  if (!state.success || !state.data.parked) return null;
  const { resumeAt } = state.data;
  const resumes = resumeAt ? new Date(resumeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
  return (
    <p className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-muted-foreground">
      <Icon name="Clock" className="size-3" />
      Quota parked{resumes ? `, resumes ${resumes}` : ""}
    </p>
  );
}

function PrimeThreadBanner({ part }: { part: "goal" | "quota" }) {
  const { scope } = useComposer();
  const threadId = scope.kind === "thread" ? scope.threadId : "";
  const isPrime = experimental_useThread(threadId).thread?.providerId === "prime";
  if (!isPrime) return null;
  return part === "goal" ? <GoalCard threadId={threadId} /> : <QuotaLine threadId={threadId} />;
}
export const GoalBanner = () => <PrimeThreadBanner part="goal" />;
export const QuotaBanner = () => <PrimeThreadBanner part="quota" />;
