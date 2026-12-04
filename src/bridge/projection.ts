// What the daemon knows about a session beyond its transcript, kept as slices of the thread's state and pushed to bb (src/state.ts primeExtensionKinds). The bridge already sees every frame, so the Info tab never asks the daemon.
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { type ChildSnapshot, childSnapshot, cronList, heartbeatList, kernelShells } from "../daemon-schemas.js";
import type { PrimeEvent } from "../events.js";
import { childEvent } from "./daemon-events.js";
import { AgentRoster, heartbeatRows, readHarnessFile, scheduleRows } from "../roster.js";
import { harnessSummary, stateDelta } from "../state.js";
import type { DaemonClient, Frame, SessionEvent } from "./daemon-client.js";

const SHELL_POLL_MS = 5000;
/** A record that says the subagent ended without error or cancellation. */
const isDone = (c: ChildSnapshot): boolean => !["running", "error", "failed", "cancelled"].includes(c.status);

/** The part of a bridge session the projection needs. */
export interface FeedSession {
  claim: { bbThreadId: string; providerThreadId: string; sessionFile: string };
  activeId: string;
  adapter: { kernelShells(shells: { pid: number; command: string; status: string }[]): PrimeEvent[] };
  shellTimer?: ReturnType<typeof setTimeout>;
}

interface Slices {
  /** The session's subagents by rlm child id: their status (the roster has no failed or cancelled) and which session each one is. */
  children: Map<string, ChildSnapshot>;
  /** Context share of each attached agent, by session id; null until its next response after a compaction. */
  context: Map<string, number | null>;
  /** Subagents whose record says they finished but whose session the roster still shows running (waiting on background work or a queued wake): they stay open in bb until the roster says idle. */
  held: Set<string>;
  /** A read that was asked for while one ran, so it runs once more. */
  reading: Map<"heartbeats" | "schedules" | "harness", boolean>;
}

export class Projection<S extends FeedSession> {
  private readonly agents = new AgentRoster();
  private readonly slices = new Map<string, Slices>();
  private tracking?: Promise<void>;
  constructor(
    private readonly daemon: DaemonClient,
    private readonly sessions: () => Iterable<S>,
    private readonly deltas: (threadId: string, deltas: ThreadDelta[]) => void,
    private readonly emit: (s: S, events: PrimeEvent[]) => void,
    private readonly rosterChanged: () => void = () => {},
    /** The plugin build this bridge runs, shown in the link slice. */
    private readonly build?: string,
  ) {
    this.agents.onChange(() => {
      this.rosterChanged();
      for (const s of this.sessions()) {
        this.settle(s);
        this.pushUsage(s);
      }
    });
  }

  /** The session's subagents that owe it work now (record running, or done while the roster still shows them working), with their durable session ids. */
  owing(s: S): { child: ChildSnapshot; sessionId: string }[] {
    const slices = this.slices.get(s.claim.bbThreadId);
    if (!slices) return [];
    return [...slices.children.values()].flatMap((child) => {
      const sessionId = this.agents.child(child.id)?.sessionId;
      return sessionId && (child.status === "running" || (isDone(child) && this.working(child.id)))
        ? [{ child, sessionId }]
        : [];
    });
  }
  /** A session is being attached: its subagents as the daemon lists them now. */
  begin(s: S, children: ChildSnapshot[]): void {
    this.slices.set(s.claim.bbThreadId, {
      children: new Map(children.map((c) => [c.id, c])),
      context: new Map(),
      held: new Set(),
      reading: new Map(),
    });
  }
  /** The roster's view of a subagent, as the prime TUI counts it: working means running, whatever its record says. */
  working(rlmChildId: string): boolean {
    return this.agents.child(rlmChildId)?.working === true;
  }
  /** The subagents that should be open in bb: the record says running, or the roster does. Waits for the roster. */
  async liveChildren(s: S, children: ChildSnapshot[]): Promise<ChildSnapshot[]> {
    this.tracking ??= this.agents.track(this.daemon).catch(() => undefined);
    await this.tracking;
    const live = children.filter((c) => c.status === "running" || (isDone(c) && this.working(c.id)));
    for (const c of live) if (isDone(c)) this.slices.get(s.claim.bbThreadId)?.held.add(c.id);
    return live;
  }
  /** The session is attached: build every slice from the daemon's answers. */
  async attach(s: S): Promise<void> {
    this.tracking ??= this.agents.track(this.daemon).catch(() => undefined);
    await this.tracking;
    this.deltas(s.claim.bbThreadId, [
      stateDelta("link", { attached: true, ...(this.build ? { build: this.build } : {}) }),
    ]);
    await Promise.all([this.pollShells(s), this.pushHeartbeats(s), this.pushSchedules(s), this.pushHarness(s)]);
    this.pushUsage(s);
  }
  /** The bridge lets go of the session: the slices stay in bb as last pushed, and say so. */
  release(s: S): void {
    clearTimeout(s.shellTimer);
    this.slices.delete(s.claim.bbThreadId);
    this.deltas(s.claim.bbThreadId, [stateDelta("link", { attached: false })]);
  }
  onFrame(frame: Frame): void {
    if (frame.type === "heartbeats_changed")
      for (const s of this.sessions()) {
        void this.pushHeartbeats(s);
        void this.pushSchedules(s);
      }
  }

  /** Frames of the thread's own session: a subagent's row changed. */
  onSessionEvent(s: S, frame: SessionEvent): void {
    const slices = this.slices.get(s.claim.bbThreadId);
    if (!slices || frame.event.type !== "rlm_child_update") return;
    const child = childSnapshot.safeParse(frame.event.child);
    if (!child.success) return;
    slices.children.set(child.data.id, child.data);
    if (isDone(child.data) && this.working(child.data.id)) slices.held.add(child.data.id);
    this.pushUsage(s);
  }
  /** The roster changed: a subagent held open because it was still working closes when it is not. */
  private settle(s: S): void {
    const slices = this.slices.get(s.claim.bbThreadId);
    if (!slices) return;
    for (const id of slices.held) {
      const child = slices.children.get(id);
      if (!child || this.working(id)) continue;
      slices.held.delete(id);
      this.emit(s, [childEvent(child)]);
    }
  }

  /** Events of the thread's session (`childActiveId` null) or of one of its subagents: context share, end of a turn, notices. */
  observe(s: S, childActiveId: string | null, events: PrimeEvent[]): void {
    const slices = this.slices.get(s.claim.bbThreadId);
    if (!slices) return;
    const childId =
      childActiveId === null
        ? null
        : ([...slices.children.values()].find((c) => c.activeSessionId === childActiveId)?.id ?? "");
    const agent =
      childId === null ? s.claim.providerThreadId : childId ? this.agents.child(childId)?.sessionId : undefined;
    let usage = false;
    for (const e of events) {
      if (e.type === "message.usage" && agent && e.contextWindow) {
        slices.context.set(agent, (100 * e.usage.totalTokens) / e.contextWindow);
        usage = true;
      } else if (e.type === "context.window" && agent && e.size) {
        slices.context.set(agent, (100 * e.used) / e.size);
        usage = true;
      } else if (e.type === "compaction.ended" && !e.aborted && agent) {
        slices.context.set(agent, null);
        usage = true;
      } else if (childId === null && (e.type === "run.completed" || e.type === "notice")) {
        void this.pushHarness(s);
        void this.pushSchedules(s);
      }
    }
    if (usage) this.pushUsage(s);
  }

  /** The kernel shells of one session as bb background tasks. Polled while one runs. */
  async pollShells(s: S): Promise<void> {
    clearTimeout(s.shellTimer);
    const reply = kernelShells.safeParse(
      await this.daemon.request({ type: "list_kernel_bash", activeSessionId: s.activeId }).catch(() => null),
    );
    if (!reply.success || !this.slices.has(s.claim.bbThreadId)) return;
    const shells = reply.data.activities;
    this.emit(s, s.adapter.kernelShells(shells));
    if (shells.some((a) => /^running/i.test(a.status)))
      s.shellTimer = setTimeout(() => void this.pollShells(s), SHELL_POLL_MS);
  }

  private pushUsage(s: S): void {
    const slices = this.slices.get(s.claim.bbThreadId);
    if (!slices) return;
    const failed = (rlmChildId: string) => {
      const status = slices.children.get(rlmChildId)?.status;
      return status === "error" || status === "cancelled" ? status : undefined;
    };
    const rows = this.agents.usageRows(s.claim.providerThreadId, (id) => slices.context.get(id) ?? null, failed);
    this.deltas(s.claim.bbThreadId, [stateDelta("usage", { rows })]);
  }

  /** One read at a time per kind; a request that arrives during a read makes it run again. */
  private async refresh(s: S, kind: "heartbeats" | "schedules" | "harness", read: () => Promise<void>): Promise<void> {
    const reading = this.slices.get(s.claim.bbThreadId)?.reading;
    if (!reading) return;
    if (reading.has(kind)) return void reading.set(kind, true);
    reading.set(kind, false);
    try {
      await read();
    } finally {
      const again = reading.get(kind);
      reading.delete(kind);
      if (again) void this.refresh(s, kind, read);
    }
  }
  private pushHeartbeats(s: S): Promise<void> {
    return this.refresh(s, "heartbeats", async () => {
      const reply = heartbeatList.safeParse(
        await this.daemon.request({ type: "heartbeats_list", activeSessionId: s.activeId }).catch(() => null),
      );
      if (reply.success)
        this.deltas(s.claim.bbThreadId, [stateDelta("heartbeats", { heartbeats: heartbeatRows(reply.data) })]);
    });
  }
  /** Scheduled jobs come and go without a frame of their own, so they are read again with the harness. */
  private pushSchedules(s: S): Promise<void> {
    return this.refresh(s, "schedules", async () => {
      const reply = cronList.safeParse(
        await this.daemon.request({ type: "cron_list", activeSessionId: s.activeId }).catch(() => null),
      );
      if (reply.success)
        this.deltas(s.claim.bbThreadId, [stateDelta("schedules", { schedules: scheduleRows(reply.data) })]);
    });
  }
  /** The harness file: the daemon writes it and says nothing, so it is read when a turn ends or a notice shows up. */
  private pushHarness(s: S): Promise<void> {
    return this.refresh(s, "harness", async () => {
      const harness = await readHarnessFile(s.claim.sessionFile, s.claim.providerThreadId);
      this.deltas(s.claim.bbThreadId, [stateDelta("harness", harnessSummary(harness))]);
    });
  }
}
