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

/**
 * The part of a bridge process that never changes: it hands bb's lines to the current logic and, when a newer build is
 * installed, replaces the logic between two moments in which nothing is in flight, keeping bb's binding to this process.
 * Lines that arrive during the swap wait and go to the new logic, in order.
 */
export class BridgeShim {
  private logic!: BridgeLogic;
  /** How the running logic was made: the build to go back to when the next one fails. */
  private factory: LogicFactory;
  /** A newer build is installed and the process was not idle: the swap happens when it becomes idle. The timer tells the threads if that takes too long. */
  private waitingFor?: { build: string; timer: ReturnType<typeof setTimeout> };
  private context?: StartContext;
  private buildId: string;
  private swapping = false;
  private waiting: string[] = [];
  private watcher?: FSWatcher;
  private readonly load: NonNullable<ShimOptions["load"]>;
  private readonly log: (message: string) => void;

  constructor(private readonly options: ShimOptions) {
    this.buildId = options.buildId;
    this.factory = options.factory;
    this.load = options.load ?? ((module) => import(pathToFileURL(module).href));
    this.log = options.log ?? (() => {});
  }

  /** Looks for a newer build when one is installed (a change in bb's artifacts directory), once at start, and whenever the process becomes idle while one waits. */
  start(context: StartContext): void {
    this.context = context;
    this.logic = this.factory({ write: this.write });
    this.logic.start(context);
    this.arm();
    void this.handover();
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

  /** What the logic writes to bb; an idle process is where a waiting swap can happen. */
  private readonly write = (line: string): void => {
    this.options.write(line);
    this.settle();
  };
  private settle(): void {
    this.arm();
    if (this.waitingFor && !this.swapping && this.logic.idle()) void this.handover();
  }

  handleLine(line: string): void {
    if (this.swapping) this.waiting.push(line);
    else {
      this.logic.handleLine(line);
      this.settle();
    }
  }

  async close(): Promise<void> {
    this.watcher?.close();
    clearTimeout(this.waitingFor?.timer);
    await this.logic?.close();
  }

  /** A newer build waits for the process to be idle; after `busyMs` the threads are told they run an older build. */
  private busy(build: string): "busy" {
    if (this.waitingFor?.build !== build) {
      clearTimeout(this.waitingFor?.timer);
      const timer = setTimeout(() => this.logic.warnStale?.(), this.options.busyMs ?? BUSY_NOTICE_MS);
      timer.unref();
      this.waitingFor = { build, timer };
    }
    return "busy";
  }

  /** One look for a newer build; swaps when one is there and the process is idle. */
  async handover(): Promise<"none" | "busy" | "swapped" | "failed"> {
    const context = this.context;
    if (!context || this.swapping) return "none";
    const next = (this.options.newest ?? ((c) => newestBuild(c.dataDir, c.pluginId)))(context);
    if (!next || next.id === this.buildId) return "none";
    if (!this.logic.idle()) return this.busy(next.id);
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
      // Idle was checked before the import; a line that arrived since is still waiting, not lost.
      if (!this.logic.idle()) return this.busy(next.id);
      const old = this.logic;
      const state = old.state();
      await old.close();
      const fresh = loaded.createLogic({ write: this.write });
      try {
        fresh.start({ ...context, handover: true });
        await fresh.restore(state);
      } catch (error) {
        this.log(`build ${next.id} could not take over: ${String(error)}`);
        await fresh.close().catch(() => {});
        const back = this.factory({ write: this.write });
        back.start({ ...context, handover: true });
        await back.restore(state);
        this.logic = back;
        return "failed";
      }
      this.logic = fresh;
      this.factory = loaded.createLogic;
      this.buildId = next.id;
      clearTimeout(this.waitingFor?.timer);
      this.waitingFor = undefined;
      return "swapped";
    } finally {
      this.swapping = false;
      const lines = this.waiting.splice(0);
      for (const line of lines) this.logic.handleLine(line);
    }
  }
}
