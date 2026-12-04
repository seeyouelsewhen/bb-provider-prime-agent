// The sessions page's rows, built on the host: one `list {all}` read (and the heartbeat list) kept until something structural happens, overlaid with the live roster the daemon pushes, so a poll costs no daemon request.
import { homedir } from "node:os";
import type { DaemonClient, Frame } from "./bridge/daemon-client.js";
import { AGENT_STATES } from "./agent-state.js";
import { heartbeatList, sessionList, type SessionSummary } from "./daemon-schemas.js";
import type { LineageRow } from "./panel-contract.js";
import { type AgentRoster, withoutBbTag } from "./roster.js";

const agentState = (status: string | undefined) => AGENT_STATES.find((s) => s === status) ?? "inactive";

/** The label ladder of the TUI: the name, else the first message (whitespace collapsed), else the folder, else the id. */
export function sessionLabel(s: Pick<SessionSummary, "sessionName" | "firstMessage" | "cwd" | "sessionId">): string {
  const collapse = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");
  const name = withoutBbTag(collapse(s.sessionName ?? ""));
  if (name) return name;
  const first = collapse(s.firstMessage ?? "");
  if (first && first !== "(no messages)") return first.length > 90 ? `${first.slice(0, 89)}…` : first;
  const folder = (s.cwd ?? "").replace(/\/+$/, "").split("/").pop();
  return folder || s.sessionId.slice(0, 8);
}

type Jobs = ReturnType<typeof heartbeatList.parse>["heartbeats"];

export class SessionCatalog {
  private sessions: SessionSummary[] = [];
  private jobs: Jobs = [];
  private dirty = true;
  private reading?: Promise<void>;
  constructor(
    private readonly daemon: DaemonClient,
    private readonly agents: AgentRoster,
  ) {
    agents.onStructure(() => (this.dirty = true));
    daemon.onFrame((frame: Frame) => {
      if (frame.type === "heartbeats_changed") this.dirty = true;
    });
  }

  /** Saved sessions have no push from the daemon: whoever watches the sessions directory says when a file came, went or changed. */
  markDirty(): void {
    this.dirty = true;
  }

  /** The rows now; the daemon is asked only when something structural happened (a roster change, a heartbeat change, a session file change). */
  async rows(): Promise<LineageRow[]> {
    if (this.dirty) await this.read();
    return this.build();
  }

  private read(): Promise<void> {
    this.reading ??= (async () => {
      this.dirty = false;
      try {
        const [list, jobs] = await Promise.all([
          this.daemon.request({ type: "list", all: true }).then((reply) => sessionList.parse(reply)),
          this.daemon
            .request({ type: "heartbeats_list" })
            .then((reply) => heartbeatList.parse(reply).heartbeats)
            .catch(() => this.jobs),
        ]);
        this.sessions = list.sessions;
        this.jobs = jobs;
      } catch (error) {
        this.dirty = true;
        throw error;
      } finally {
        this.reading = undefined;
      }
    })();
    return this.reading;
  }

  private build(): LineageRow[] {
    const byFile = new Map<string, SessionSummary>();
    const byActive = new Map<string, SessionSummary>();
    for (const s of this.sessions) {
      if (s.sessionFile) byFile.set(s.sessionFile, s);
      byActive.set(s.activeSessionId, s);
    }
    const rows: LineageRow[] = [];
    for (const s of this.sessions) {
      const isSubagent = (s.rlmDepth ?? 0) > 0 || s.runtimeKind === "subagent";
      // A Decision API child never renders (its spend stays in its parent's total); a draft is no session yet.
      if (s.decisionChild || s.lifecycle === "draft") continue;
      // An empty session shows only when it has a name or is a subagent (the TUI's rule).
      if (s.messageCount === 0 && !s.sessionName && !isSubagent) continue;
      // A subagent nests under the session its parent path names; a fork (depth 0 with a parent path) stays a root.
      const parent = isSubagent
        ? ((s.parentSessionPath ? byFile.get(s.parentSessionPath) : undefined) ??
          (s.parentActiveSessionId ? byActive.get(s.parentActiveSessionId) : undefined))
        : undefined;
      const live = this.agents.rowOf(s.sessionId);
      const own = this.jobs.filter(
        ({ job }) =>
          job.sessionId === s.sessionId || (job.activeSessionId && job.activeSessionId === s.activeSessionId),
      );
      const label = live?.statusLabel;
      const workerState = live?.summary.workerState ?? s.workerState;
      const attention =
        label === "failed" || workerState === "failed"
          ? "failed"
          : label === "recovering" || (workerState && workerState !== "ready" && live)
            ? "recovering"
            : (live?.summary.isQuotaParked ?? s.isQuotaParked)
              ? "parked"
              : null;
      rows.push({
        sessionId: s.sessionId,
        model: s.model ? { provider: s.model.provider, id: s.model.id } : null,
        thinking: s.thinkingLevel ? (s.thinkingLevel === "off" ? "none" : s.thinkingLevel) : null,
        homeLike: s.cwd === homedir() || s.cwd === "/",
        attention,
        workerId: live && live.status !== "inactive" ? s.activeSessionId : null,
        childId: s.rlmChildId ?? null,
        parentWorkerId: s.parentActiveSessionId ?? null,
        name: s.sessionName ?? "",
        parentSessionId: parent && parent.sessionId !== s.sessionId ? parent.sessionId : null,
        isSubagent,
        status: agentState(live?.status),
        lifecycle: s.lifecycle === "archived" ? "archived" : "live",
        label: sessionLabel(s),
        sessionFile: s.sessionFile ?? null,
        cwd: s.cwd ?? null,
        cost: live?.summary.totalUsage?.cost ?? s.totalUsage?.cost ?? null,
        ownCost: live?.summary.usage?.cost ?? s.usage?.cost ?? null,
        lastActivityAt: s.lastActivityAt ?? s.modified ?? null,
        created: s.created ?? null,
        attached: (s.attachedClients ?? 0) > 0,
        heartbeats: { total: own.length, active: own.filter(({ job }) => job.status === "active").length },
      });
    }
    return rows;
  }
}
