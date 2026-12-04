import { toast } from "sonner";
import { experimental_useSidebarThreads, useRpc } from "@get-bb/plugin-sdk/app";
import type { primeAppContract } from "../panel-contract.js";

interface ChildThread {
  providerId: string;
  parentThreadId: string | null;
  originKind: "fork" | null;
  originPluginId: string | null;
}
/** A bb thread this provider made for a subagent of its parent thread (a hidden fork or a thread of another provider is not one). */
export const isSubagentThread = (thread: ChildThread): boolean =>
  thread.providerId === "prime" &&
  thread.parentThreadId !== null &&
  thread.originKind === null &&
  thread.originPluginId === "provider-prime";

type Call = (method: "cancelSubagent", input: { threadId: string }) => Promise<unknown>;
export interface CancelData {
  subagents: ReadonlySet<string>;
  call: Call;
}

/** The app-wide data of the "Cancel subagent" thread action: which threads are subagent threads, and the call. */
export function useCancelData(): CancelData {
  const { threads } = experimental_useSidebarThreads();
  const rpc = useRpc<typeof primeAppContract>();
  return {
    subagents: new Set(threads.filter(isSubagentThread).map((thread) => thread.id)),
    call: (method, input) => rpc.call(method, input),
  };
}

/** The action for one thread: only a subagent's thread has it, and picking its one choice is the confirmation. */
export function cancelSubagentAction(threadId: string, data: CancelData) {
  if (!data.subagents.has(threadId)) return null;
  return {
    label: "Cancel subagent",
    icon: "X",
    variant: "destructive" as const,
    choices: {
      heading: "Cancel this subagent?",
      hint: "It stops the subagent for good; its parent is told.",
      items: [{ id: "cancel", label: "Cancel subagent", icon: "X" }],
    },
    run: async ({ value }: { value?: string }) => {
      if (value !== "cancel") return;
      try {
        await data.call("cancelSubagent", { threadId });
        toast.success("Subagent cancelled");
      } catch (error) {
        toast.error("Couldn't cancel the subagent", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
