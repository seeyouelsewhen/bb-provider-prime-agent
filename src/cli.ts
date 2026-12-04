// `bb prime ...`: the daemon-side facts of a Prime thread (cost tree, session stats, heartbeats) as terminal output.
import { cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import type { Snapshot, SessionStats } from "./panel-contract.js";

/** What the CLI reads from a Prime thread; server.ts answers each from the host entry. */
export interface PrimeThreadReads {
  sessionStats(threadId: string): Promise<SessionStats>;
  snapshot(threadId: string): Promise<Snapshot>;
  /** A thread's panel facts changed (the bridge saw it in the daemon's events): the reads that show them refresh. */
  changed(threadId: string): Promise<void>;
  /** Binds a child thread to the provider process that drives it (a hidden message the thread answers by itself). */
  rebind(threadId: string): Promise<void>;
}

const money = (usd: number) => `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
const thread = [{ name: "thread", description: "bb thread id of a Prime thread", required: true }] as const;
const json = { json: { type: "boolean", description: "Print machine-readable JSON output" } } as const;
const emit = (wantsJson: boolean | undefined, data: unknown, text: string) => ({
  exitCode: 0,
  stdout: `${wantsJson ? JSON.stringify(data, null, 2) : text}\n`,
});

export function formatStats(stats: SessionStats): string {
  return [
    stats.sessionFile,
    `${stats.userMessages} user, ${stats.assistantMessages} assistant, ${stats.toolCalls} tool calls, ${stats.toolResults} results, ${stats.totalMessages} messages`,
    `cost ${money(stats.cost)}`,
  ].join("\n");
}
export function formatTree(tree: Snapshot["usage"]): string {
  return tree.rows
    .map((r) => {
      const context = r.contextPercent === null ? "" : `  context ${Math.round(r.contextPercent)}%`;
      return `${"  ".repeat(r.depth)}${r.label.slice(0, 60)} [${r.status}] ${r.model ?? "-"}  own ${r.ownTokens} tok ${money(r.ownCost)}  total ${r.totalTokens} tok ${money(r.totalCost)}${context}`;
    })
    .join("\n");
}
export function formatHeartbeats(heartbeats: Snapshot["heartbeats"]["heartbeats"]): string {
  return heartbeats.length
    ? heartbeats
        .map(
          (h) =>
            `${h.label ?? h.id}  ${h.status}  ${h.schedule}  runs ${h.runCount}  next ${h.nextRunAt ?? "-"}\n  ${h.prompt.slice(0, 120)}`,
        )
        .join("\n")
    : "No heartbeats.";
}
export function primeCli(reads: PrimeThreadReads) {
  const live = (id: string) =>
    reads.snapshot(id).catch((error: unknown) => {
      throw new PluginCliError(error instanceof Error ? error.message : String(error), { code: "snapshot_failed" });
    });
  return defineCli({
    name: "prime",
    summary: "Daemon-side facts of Prime threads",
    commands: {
      stats: cliCommand({
        summary: "Session file, message counts and cost",
        positionals: thread,
        options: json,
        run: async ({ positionals, options }) => {
          const stats = await reads.sessionStats(positionals.thread);
          return emit(options.json, stats, formatStats(stats));
        },
      }),
      context: cliCommand({
        summary: "Usage and cost of the session and its subagents",
        positionals: thread,
        options: json,
        run: async ({ positionals, options }) => {
          const tree = (await live(positionals.thread)).usage;
          return emit(options.json, tree, formatTree(tree));
        },
      }),
      changed: cliCommand({
        summary: "Say that a thread's panel facts changed (used by the bridge itself)",
        positionals: thread,
        run: async ({ positionals }) => {
          await reads.changed(positionals.thread);
          return { exitCode: 0, stdout: "refreshed\n" };
        },
      }),
      rebind: cliCommand({
        summary: "Bind a subagent's thread to the running Prime bridge (used by the bridge itself)",
        positionals: thread,
        run: async ({ positionals }) => {
          await reads.rebind(positionals.thread);
          return { exitCode: 0, stdout: "bound\n" };
        },
      }),
      heartbeats: cliCommand({
        summary: "The session's heartbeats",
        positionals: thread,
        options: json,
        run: async ({ positionals, options }) => {
          const { heartbeats } = (await live(positionals.thread)).heartbeats;
          return emit(options.json, heartbeats, formatHeartbeats(heartbeats));
        },
      }),
    },
  });
}
