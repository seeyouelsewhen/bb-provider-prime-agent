import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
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
  const root = join(dataDir, "..", "..", "..", "plugin-host-artifacts", pluginId);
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

/** How long a newer build may wait for the process to be idle before its threads are told. */
const BUSY_NOTICE_MS = 120_000;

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
  /** Since when a newer build has been waiting for the process to be idle, and whether its thread were told. */
  private waitingSince?: { build: string; at: number; told: boolean };
  private context?: StartContext;
  private buildId: string;
  private swapping = false;
  private waiting: string[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private readonly load: NonNullable<ShimOptions["load"]>;
  private readonly log: (message: string) => void;

  constructor(private readonly options: ShimOptions) {
    this.buildId = options.buildId;
    this.factory = options.factory;
    this.load = options.load ?? ((module) => import(pathToFileURL(module).href));
    this.log = options.log ?? (() => {});
  }

  start(context: StartContext, checkMs: number): void {
    this.context = context;
    this.logic = this.factory({ write: this.options.write });
    this.logic.start(context);
    this.timer = setInterval(() => void this.handover(), checkMs);
    this.timer.unref();
  }

  handleLine(line: string): void {
    if (this.swapping) this.waiting.push(line);
    else this.logic.handleLine(line);
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.logic?.close();
  }

  /** A newer build waits for the process to be idle; after `busyMs` the threads are told they run an older build. */
  private busy(build: string): "busy" {
    const now = Date.now();
    if (this.waitingSince?.build !== build) this.waitingSince = { build, at: now, told: false };
    if (!this.waitingSince.told && now - this.waitingSince.at >= (this.options.busyMs ?? BUSY_NOTICE_MS)) {
      this.waitingSince.told = true;
      this.logic.warnStale?.();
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
      const fresh = loaded.createLogic({ write: this.options.write });
      try {
        fresh.start({ ...context, handover: true });
        await fresh.restore(state);
      } catch (error) {
        this.log(`build ${next.id} could not take over: ${String(error)}`);
        await fresh.close().catch(() => {});
        const back = this.factory({ write: this.options.write });
        back.start({ ...context, handover: true });
        await back.restore(state);
        this.logic = back;
        return "failed";
      }
      this.logic = fresh;
      this.factory = loaded.createLogic;
      this.buildId = next.id;
      this.waitingSince = undefined;
      return "swapped";
    } finally {
      this.swapping = false;
      const lines = this.waiting.splice(0);
      for (const line of lines) this.logic.handleLine(line);
    }
  }
}
