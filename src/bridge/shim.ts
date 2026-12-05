import { debug } from "./debug.js";
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  LOGIC_CONTRACT,
  type BridgeLogic,
  type CurrentBuild,
  type LogicFactory,
  type StartContext,
} from "./logic-contract.js";

/**
 * bb keeps the newest build of a plugin in `<bb home>/plugin-host-artifacts/<plugin id>/<build hash>/host.mjs`; the data dir sits at
 * `<bb home>/plugins/<plugin id>/bridge-data`. A reload that installs a newer build shows up here at once, before any new process starts.
 */
export function newestBuild(dataDir: string, pluginId: string): CurrentBuild | undefined {
  const root = buildsRoot(dataDir, pluginId);
  try {
    const builds = readdirSync(root)
      .map((id) => ({ id, module: join(root, id, "host.mjs") }))
      .filter((build) => existsSync(build.module))
      .map((build) => ({ build, at: statSync(build.module).mtimeMs }));
    return builds.sort((a, b) => b.at - a.at)[0]?.build;
  } catch {
    return undefined;
  }
}

/** How long a newer build may wait for the process to be idle before its threads are told: the one timer here, because the time itself is the news. */
const BUSY_NOTICE_MS = 120_000;
const buildsRoot = (dataDir: string, pluginId: string) =>
  join(dataDir, "..", "..", "..", "plugin-host-artifacts", pluginId);

export interface ShimOptions {
  /** Overrides how long a newer build waits for idle before the notice. */
  busyMs?: number;
  factory: LogicFactory;
  /** The build this process started as. */
  buildId: string;
  /** Writes one line to bb. */
  write: (line: string) => void;
  /** How a newer build's logic is loaded; the module path comes from `current-build.json`. */
  load?: (module: string) => Promise<{ LOGIC_CONTRACT?: number; createLogic?: LogicFactory }>;
  log?: (message: string) => void;
  /** Where the newest installed build is; by default bb's plugin-host-artifacts. */
  newest?: (context: StartContext) => CurrentBuild | undefined;
}

/** One logic and what it was made from. Threads are told apart by `index`, which tags the requests it sends to bb. */
interface Entry {
  index: number;
  logic: BridgeLogic;
  factory: LogicFactory;
  buildId: string;
}
type Parsed = { id?: string | number; method?: string; params?: { threadId?: string; requestId?: string | number } };
const NEW_THREAD = new Set(["thread/start", "thread/resume", "thread/fork"]);

/**
 * The part of a bridge process that never changes: it hands bb's lines to the logic that serves each thread and, when a newer build is
 * installed, starts the newer logic beside the older one and moves each thread over at its own idle moment (a logic without the per-thread
 * methods is swapped whole, when the whole process is idle). bb keeps its binding to this process throughout. Lines for a thread that is
 * moving wait and go to the new logic, in order.
 */
export class BridgeShim {
  /** Oldest first; the last one serves every new thread. */
  private entries: Entry[] = [];
  private routes = new Map<string, Entry>();
  private nextIndex = 0;
  /** Threads in the middle of a move, with the lines that arrived for them. */
  private moving = new Map<string, string[]>();
  private get primary(): Entry {
    return this.entries[this.entries.length - 1]!;
  }
  private get logic(): BridgeLogic {
    return this.primary.logic;
  }
  /** A newer build is installed and some thread was not idle: it moves at its idle moment. The timer tells those threads if that takes too long. */
  private waitingFor?: { build: string; timer: ReturnType<typeof setTimeout> };
  private context?: StartContext;
  private swapping = false;
  private draining = false;
  private drainAgain = false;
  private waiting: string[] = [];
  private watcher?: FSWatcher;
  private readonly load: NonNullable<ShimOptions["load"]>;
  private readonly log: (message: string) => void;

  constructor(private readonly options: ShimOptions) {
    this.load = options.load ?? ((module) => import(pathToFileURL(module).href));
    this.log = options.log ?? (() => {});
  }

  /** Looks for a newer build when one is installed (a change in bb's artifacts directory), once at start, and whenever a thread or the process becomes idle while one waits. */
  start(context: StartContext): void {
    this.context = context;
    const entry = this.entry(this.options.factory, this.options.buildId);
    this.entries.push(entry);
    entry.logic.start(context);
    this.arm();
    void this.handover();
  }

  private entry(factory: LogicFactory, buildId: string): Entry {
    const index = this.nextIndex++;
    const entry: Entry = { index, factory, buildId, logic: undefined as never };
    entry.logic = factory({ write: (line) => this.write(entry, line) });
    return entry;
  }

  /**
   * Watches the artifacts directory, and its parent while it does not exist yet, including what is written inside a new build's directory
   * (a build's `host.mjs` can land after its directory). A watcher that ends is put up again the next time the process is idle or writes.
   */
  private arm(): void {
    const context = this.context;
    if (this.watcher || this.options.newest || !context) return;
    const root = buildsRoot(context.dataDir, context.pluginId);
    const target = existsSync(root) ? root : dirname(root);
    if (!existsSync(target)) return;
    const onChange = () => {
      if (target !== root && existsSync(root)) {
        this.watcher?.close();
        this.watcher = undefined;
        this.arm();
      }
      void this.handover();
    };
    const lost = () => (this.watcher = undefined);
    try {
      this.watcher = watch(target, { persistent: false, recursive: true }, onChange);
    } catch {
      try {
        this.watcher = watch(target, { persistent: false }, onChange);
      } catch {
        return;
      }
    }
    this.watcher.on("error", lost);
    this.watcher.on("close", lost);
  }

  /** A request a logic sends to bb carries its index in its id, so the response finds its way back to that logic. */
  private write(entry: Entry, line: string): void {
    let out = line;
    if ((this.entries.length > 1 || entry.index > 0) && line.includes('"method"') && line.includes('"id"')) {
      const msg = JSON.parse(line) as Parsed & Record<string, unknown>;
      if (msg.id !== undefined && msg.method !== undefined)
        out = JSON.stringify({ ...msg, id: `${entry.index}~${msg.id}` });
    }
    this.options.write(out);
    this.settle();
  }

  /** What bb sent, to the logic it is for. */
  private deliver(line: string): void {
    if (this.entries.length === 1 && this.primary.index === 0 && !this.moving.size)
      return this.primary.logic.handleLine(line);
    let msg: Parsed & Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.primary.logic.handleLine(line);
    }
    const tagged = (value: unknown) => /^(\d+)~(.*)$/s.exec(String(value));
    if (msg.method === undefined && msg.id !== undefined) {
      const m = tagged(msg.id);
      const entry = m
        ? this.entries.find((e) => e.index === Number(m[1]))
        : (this.entries.find((e) => e.index === 0) ?? this.primary);
      return entry?.logic.handleLine(m ? JSON.stringify({ ...msg, id: m[2] }) : line);
    }
    if (msg.method === "notifications/cancelled" && msg.params?.requestId !== undefined) {
      const m = tagged(msg.params.requestId);
      if (m) {
        const entry = this.entries.find((e) => e.index === Number(m[1]));
        return entry?.logic.handleLine(JSON.stringify({ ...msg, params: { ...msg.params, requestId: m[2] } }));
      }
    }
    const thread = msg.params?.threadId;
    if (typeof thread !== "string") return this.primary.logic.handleLine(line);
    const held = this.moving.get(thread);
    if (held) return void held.push(line);
    const serves = (e: Entry) => e.logic.threads?.().some((t) => t.thread === thread) === true;
    const starts = msg.method !== undefined && NEW_THREAD.has(msg.method);
    let entry = this.routes.get(thread);
    // A thread started before the second logic existed is found where it is served; a new one goes to the newest.
    if (!entry || (starts && !serves(entry))) entry = (starts ? undefined : this.entries.find(serves)) ?? this.primary;
    this.routes.set(thread, entry);
    entry.logic.handleLine(line);
  }

  handleLine(line: string): void {
    if (this.swapping) this.waiting.push(line);
    else {
      this.deliver(line);
      this.settle();
    }
  }

  async close(): Promise<void> {
    this.watcher?.close();
    clearTimeout(this.waitingFor?.timer);
    await Promise.all(this.entries.map((e) => e.logic.close()));
  }

  /** Something may have become idle: a thread of an older logic moves, a waiting whole-process swap happens. */
  private settle(): void {
    this.arm();
    if (this.entries.length > 1) void this.drain();
    else if (this.waitingFor && !this.swapping && this.logic.idle()) void this.handover();
  }

  /** Newer build waiting: after `busyMs` the threads that have not moved are told, truthfully, that they will. */
  private busy(build: string): "busy" {
    if (this.waitingFor?.build !== build) {
      clearTimeout(this.waitingFor?.timer);
      const timer = setTimeout(
        () => this.entries.filter((e) => e.buildId !== build).forEach((e) => e.logic.warnStale?.()),
        this.options.busyMs ?? BUSY_NOTICE_MS,
      );
      timer.unref();
      this.waitingFor = { build, timer };
    }
    return "busy";
  }

  /** Moves each idle thread of an older logic to the newest; an older logic with no thread left closes. */
  private async drain(): Promise<"busy" | "swapped"> {
    if (this.draining) {
      this.drainAgain = true;
      return "busy";
    }
    this.draining = true;
    try {
      let remaining = 0;
      for (const old of this.entries.slice(0, -1)) {
        for (const { thread, idle } of old.logic.threads?.() ?? []) {
          if (idle) await this.move(old, this.primary, thread);
        }
        const left = old.logic.threads?.().length ?? 0;
        if (left === 0) {
          this.entries = this.entries.filter((e) => e !== old);
          await old.logic.close().catch(() => {});
        } else remaining += left;
      }
      if (this.entries.length === 1) this.routes.clear();
      else for (const [thread, e] of this.routes) if (!this.entries.includes(e)) this.routes.delete(thread);
      if (remaining === 0) {
        clearTimeout(this.waitingFor?.timer);
        this.waitingFor = undefined;
        return "swapped";
      }
      return this.busy(this.primary.buildId);
    } finally {
      this.draining = false;
      const again = this.drainAgain;
      this.drainAgain = false;
      // A write can report an idle edge while this pass awaits another thread's restore.
      if (again && this.entries.length > 1) queueMicrotask(() => void this.drain());
    }
  }

  private async move(from: Entry, to: Entry, thread: string): Promise<void> {
    debug(`move ${thread}: ${from.buildId} -> ${to.buildId}`);
    this.moving.set(thread, []);
    try {
      const attach = await from.logic.takeThread?.(thread);
      if (!attach) return;
      try {
        await to.logic.restore({ setup: [], threads: attach });
        this.routes.set(thread, to);
      } catch (error) {
        this.log(`build ${to.buildId} could not take thread ${thread}: ${String(error)}`);
        await from.logic.restore({ setup: [], threads: attach });
      }
    } finally {
      const lines = this.moving.get(thread) ?? [];
      this.moving.delete(thread);
      for (const line of lines) this.deliver(line);
    }
  }

  /** One look for a newer build: a logic that moves thread by thread is started beside the older one, any other is swapped whole when the process is idle. */
  async handover(): Promise<"none" | "busy" | "swapped" | "failed"> {
    const before = this.primary.buildId;
    const result = await this.handoverOnce();
    // A build announced while this one was being loaded was not looked at: look again.
    if (this.primary.buildId !== before && result !== "failed") {
      const next = this.newest();
      if (next && next.id !== this.primary.buildId) return this.handover();
    }
    return result;
  }

  private newest(): { id: string; module: string } | undefined {
    const context = this.context;
    return context ? (this.options.newest ?? ((c) => newestBuild(c.dataDir, c.pluginId)))(context) : undefined;
  }

  private async handoverOnce(): Promise<"none" | "busy" | "swapped" | "failed"> {
    const context = this.context;
    if (!context || this.swapping) return "none";
    const next = this.newest();
    if (!next || next.id === this.primary.buildId) return this.entries.length > 1 ? this.drain() : "none";
    const perThread = typeof this.logic.takeThread === "function";
    if (!perThread && !this.logic.idle()) return this.busy(next.id);
    this.swapping = true;
    try {
      const loaded = await this.load(next.module).catch((error: unknown) => {
        this.log(`could not load build ${next.id}: ${String(error)}`);
      });
      if (!loaded || loaded.LOGIC_CONTRACT !== LOGIC_CONTRACT || !loaded.createLogic) {
        this.log(`build ${next.id} does not speak this shim's contract`);
        this.logic.warnStale?.();
        return "failed";
      }
      if (!perThread) return await this.swapWhole(next.id, loaded.createLogic, context);
      const old = this.primary;
      const fresh = this.entry(loaded.createLogic, next.id);
      try {
        fresh.logic.start({ ...context, handover: true });
        await fresh.logic.restore({ setup: old.logic.state().setup, threads: [] });
      } catch (error) {
        this.log(`build ${next.id} could not start beside the older one: ${String(error)}`);
        await fresh.logic.close().catch(() => {});
        return "failed";
      }
      this.entries.push(fresh);
    } finally {
      this.swapping = false;
      const lines = this.waiting.splice(0);
      for (const line of lines) this.deliver(line);
    }
    return this.drain();
  }

  /** The older logic cannot move thread by thread: replace it when nothing is in flight. */
  private async swapWhole(
    buildId: string,
    factory: LogicFactory,
    context: StartContext,
  ): Promise<"busy" | "swapped" | "failed"> {
    // Idle was checked before the import; a line that arrived since is still waiting, not lost.
    if (!this.logic.idle()) return this.busy(buildId);
    const old = this.primary;
    debug(`swapWhole ${old.buildId} -> ${buildId}`);
    const state = old.logic.state();
    await old.logic.close();
    const fresh = this.entry(factory, buildId);
    try {
      fresh.logic.start({ ...context, handover: true });
      await fresh.logic.restore(state);
    } catch (error) {
      this.log(`build ${buildId} could not take over: ${String(error)}`);
      await fresh.logic.close().catch(() => {});
      const back = this.entry(old.factory, old.buildId);
      back.logic.start({ ...context, handover: true });
      await back.logic.restore(state);
      this.entries[this.entries.length - 1] = back;
      return "failed";
    }
    this.entries[this.entries.length - 1] = fresh;
    clearTimeout(this.waitingFor?.timer);
    this.waitingFor = undefined;
    return "swapped";
  }
}
