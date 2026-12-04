// What the Info tab and the harness tab share: the thread's pushed slices, the daemon snapshot read while no bridge pushes, and the action runner.
import { useMemo } from "react";
import { toast } from "sonner";
import { experimental_useThread, experimental_useThreadExtensionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { primeAppContract, Snapshot } from "../panel-contract.js";
import { primeExtensionKinds } from "../state.js";
import { useRead } from "./rpc.js";

type Kinds = typeof primeExtensionKinds;
type Slice<K extends keyof Kinds> = z.infer<Kinds[K]["state"]>;

const useParsed = <K extends keyof Kinds>(threadId: string, kind: K): Slice<K> | null => {
  const pushed = experimental_useThreadExtensionState(threadId, kind);
  return useMemo(() => {
    const parsed = primeExtensionKinds[kind].state.safeParse(pushed);
    return parsed.success ? (parsed.data as Slice<K>) : null;
  }, [kind, pushed]);
};

/** The Prime-specific facts of a thread: each slice as the bridge last pushed it (bb keeps and shows the latest), or the daemon's snapshot while the bridge says it is not attached. `isPrime` is false for any other provider's thread, which then reads nothing. */
export function useSessionFacts(threadId: string) {
  const isPrime = experimental_useThread(threadId).thread?.providerId === "prime";
  const heartbeats = useParsed(threadId, "heartbeats");
  const schedules = useParsed(threadId, "schedules");
  const usage = useParsed(threadId, "usage");
  const harness = useParsed(threadId, "harness");
  const detached = useParsed(threadId, "link")?.attached === false;
  const read = useRead("snapshot", { threadId }, { enabled: isPrime && detached });
  const snapshot: Snapshot | undefined = detached ? read.data : undefined;
  return {
    isPrime,
    heartbeats: (snapshot?.heartbeats ?? heartbeats)?.heartbeats ?? [],
    schedules: (snapshot?.schedules ?? schedules)?.schedules ?? [],
    usage: (snapshot?.usage ?? usage)?.rows ?? [],
    harness: snapshot ? snapshot.harness : harness,
    /** Re-reads the snapshot after an action; an attached session pushes the result itself. */
    refresh: () => {
      if (detached) read.reload();
    },
  };
}

export const useCall = () => useRpc<typeof primeAppContract>();
const failure = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Runs one action; success and failure both reach the user as toasts. */
export async function act(what: string, run: () => Promise<unknown>, done?: string) {
  try {
    await run();
    if (done) toast.success(done);
    return true;
  } catch (e) {
    toast.error(`Couldn't ${what}`, { description: failure(e) });
    return false;
  }
}
