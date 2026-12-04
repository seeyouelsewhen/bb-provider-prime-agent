// The harness action tab: what the session learned, and rolling a refinement back.
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../components/ui/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Icon } from "../../components/ui/icon";
import type { HarnessSummary } from "../state.js";
import { Rows } from "./primitives.js";
import { act, useCall, useSessionFacts } from "./pushed.js";

function RefinementRow({
  threadId,
  refinement,
  onRolledBack,
}: {
  threadId: string;
  refinement: HarnessSummary["recent"][number];
  onRolledBack: () => void;
}) {
  const rpc = useCall();
  const [open, setOpen] = useState(false);
  return (
    <div role="listitem" className="flex items-center gap-2 py-2.5">
      <Icon name="History" className="size-3.5 shrink-0 text-subtle-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm" title={refinement.trigger}>
          {refinement.trigger || refinement.id}
        </p>
        <p className="text-2xs tabular-nums text-subtle-foreground">
          {refinement.id} · {refinement.changes} {refinement.changes === 1 ? "change" : "changes"}
        </p>
      </div>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        Roll back…
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Roll back refinement?</AlertDialogTitle>
            <AlertDialogDescription>
              This undoes {refinement.changes} {refinement.changes === 1 ? "change" : "changes"} made by {refinement.id}
              . Entries changed since then are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() =>
                void act(
                  "roll back",
                  () => rpc.call("harnessRollback", { threadId, refinementId: refinement.id }),
                  `Rolled back ${refinement.id}`,
                ).then(onRolledBack)
              }
            >
              Roll back
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function HarnessGroup({ kind, titles }: { kind: string; titles: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="py-2">
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 text-xs font-semibold text-muted-foreground">
        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3" />
        <span className="capitalize">{kind}</span>
        <span className="tabular-nums text-subtle-foreground">{titles.length}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-1.5 space-y-1 pl-4.5">
          {titles.map((title, i) => (
            <li key={i} className="truncate text-sm" title={title}>
              {title}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function HarnessTab({ threadId }: { threadId: string }) {
  const { harness, refresh } = useSessionFacts(threadId);
  const kinds = harness ? Object.entries(harness.titles).filter(([, titles]) => titles.length) : [];
  if (!harness || (!kinds.length && !harness.refinements))
    return <p className="p-4 text-sm text-muted-foreground">No harness state yet.</p>;
  return (
    <div className="space-y-4 overflow-y-auto p-4">
      {kinds.length > 0 && (
        <div role="list" className="divide-y divide-border rounded-lg border border-border bg-card px-4">
          {kinds.map(([kind, titles]) => (
            <HarnessGroup key={kind} kind={kind} titles={titles} />
          ))}
        </div>
      )}
      {harness.recent.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">Refinements</h3>
          <Rows>
            {harness.recent.map((r) => (
              <RefinementRow key={r.id} threadId={threadId} refinement={r} onRolledBack={refresh} />
            ))}
          </Rows>
        </div>
      )}
    </div>
  );
}
