// What the bridge knows about a session's subagents beyond the stream: which are working (the roster's view), which are held open, and the kernel shells as background tasks.
// UI-only facts of a thread (cost rows, heartbeats, harness, goal) are not pushed here: bb stores every delta as a thread event and the app reloads the message window per event, so the panels read them through plugin RPC.
import { type ChildSnapshot, childSnapshot, kernelShells } from "../daemon-schemas.js";
import type { PrimeEvent } from "../events.js";
import { childEvent, isRefineWorker } from "./daemon-events.js";
import { AgentRoster } from "../roster.js";
import type { DaemonClient, SessionEvent } from "./daemon-client.js";

/** A record that says the subagent ended without error or cancellation. */
const isDone = (c: ChildSnapshot): boolean => !["running", "error", "failed", "cancelled"].includes(c.status);

/** The part of a bridge session the projection needs. */
export interface FeedSession {
  claim: { bbThreadId: string; providerThreadId: string; sessionFile: string };
  activeId: string;
  adapter: { kernelShells(shells: { pid: number; command: string; status: string }[]): PrimeEvent[] };
}

interface Tracked {
  /** The session's subagents by rlm child id: their status (the roster has no failed or cancelled) and which session each one is. */
  children: Map<string, ChildSnapshot>;
  /** Subagents whose record says they finished but whose session the roster still shows running (waiting on background work or a queued wake): they stay open in bb until the roster says idle. */
  held: Set<string>;
}

export class Projection<S extends FeedSession> {
  private readonly agents = new AgentRoster();
  private readonly tracked = new Map<string, Tracked>();
  private tracking?: Promise<void>;
  constructor(
    private readonly daemon: DaemonClient,
    private readonly sessions: () => Iterable<S>,
    private readonly emit: (s: S, events: PrimeEvent[]) => void,
    private readonly rosterChanged: () => void = () => {},
  ) {
    this.agents.onChange(() => {
      this.rosterChanged();
      for (const s of this.sessions()) this.settle(s);
    });
  }

  /** Follows the daemon's roster (idempotent): a parent session needs it, and so does a child thread served by a process that holds no parent. */
  track(): void {
    this.tracking ??= this.agents.track(this.daemon).catch(() => undefined);
  }
  /** The session's subagents that owe it work now (record running, or done while the roster still shows them working), with their durable session ids. */
  owing(s: S): { child: ChildSnapshot; sessionId: string }[] {
    const tracked = this.tracked.get(s.claim.bbThreadId);
    if (!tracked) return [];
    return [...tracked.children.values()].flatMap((child) => {
      const sessionId = this.agents.child(child.id)?.sessionId;
      return sessionId &&
        !isRefineWorker(child.sessionName) &&
        (child.status === "running" || (isDone(child) && this.working(child.id)))
        ? [{ child, sessionId }]
        : [];
    });
  }
  /** A session is being attached: its subagents as the daemon lists them now. */
  begin(s: S, children: ChildSnapshot[]): void {
    this.tracked.set(s.claim.bbThreadId, { children: new Map(children.map((c) => [c.id, c])), held: new Set() });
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
    for (const c of live) if (isDone(c)) this.tracked.get(s.claim.bbThreadId)?.held.add(c.id);
    return live;
  }
  /** The session is attached: the roster is tracked and its kernel shells shown. */
  async attach(s: S): Promise<void> {
    this.tracking ??= this.agents.track(this.daemon).catch(() => undefined);
    await this.tracking;
    await this.pollShells(s);
  }
  /** The bridge lets go of the session. */
  release(s: S): void {
    this.tracked.delete(s.claim.bbThreadId);
  }

  /** Frames of the thread's own session: a subagent's row changed. */
  onSessionEvent(s: S, frame: SessionEvent): void {
    const tracked = this.tracked.get(s.claim.bbThreadId);
    if (!tracked || frame.event.type !== "rlm_child_update") return;
    const child = childSnapshot.safeParse(frame.event.child);
    if (!child.success) return;
    tracked.children.set(child.data.id, child.data);
    if (isDone(child.data) && this.working(child.data.id)) tracked.held.add(child.data.id);
  }
  /** The roster changed: a subagent held open because it was still working closes when it is not. */
  private settle(s: S): void {
    const tracked = this.tracked.get(s.claim.bbThreadId);
    if (!tracked) return;
    for (const id of tracked.held) {
      const child = tracked.children.get(id);
      if (!child || this.working(id)) continue;
      tracked.held.delete(id);
      this.emit(s, [childEvent(child)]);
    }
  }

  /** The kernel shells of one session as bb background tasks, read when something says they may have changed: attach, a cell that started a shell, the end of a run. A finished shell also closes with its bash-done notice. */
  async pollShells(s: S): Promise<void> {
    const reply = kernelShells.safeParse(
      await this.daemon.request({ type: "list_kernel_bash", activeSessionId: s.activeId }).catch(() => null),
    );
    if (!reply.success || !this.tracked.has(s.claim.bbThreadId)) return;
    const shells = reply.data.activities;
    this.emit(s, s.adapter.kernelShells(shells));
  }
}
