// What the Info tab and the harness tab share: the thread's pushed slices, the daemon snapshot read while no bridge pushes, and the action runner.
import { toast } from "sonner";
import { experimental_useThread, useRpc } from "@get-bb/plugin-sdk/app";
import type { primeAppContract, Snapshot } from "../panel-contract.js";
import { useRead } from "./rpc.js";

/** The Prime-specific facts of a thread, read from the daemon through plugin RPC: bb refreshes the read when the server sees them change, and none of it is stored as thread events. `isPrime` is false for any other provider's thread, which then reads nothing. */
export function useSessionFacts(threadId: string) {
  const isPrime = experimental_useThread(threadId).thread?.providerId === "prime";
  const read = useRead("snapshot", { threadId }, { enabled: isPrime });
  const snapshot: Snapshot | undefined = read.data;
  return {
    isPrime,
    heartbeats: snapshot?.heartbeats.heartbeats ?? [],
    schedules: snapshot?.schedules.schedules ?? [],
    usage: snapshot?.usage.rows ?? [],
    harness: snapshot ? snapshot.harness : null,
    /** Reads the facts again after an action. */
    refresh: () => read.reload(),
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
