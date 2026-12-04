import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOGIC_CONTRACT, type BridgeLogic, type LogicFactory, type LogicState } from "../src/bridge/logic-contract.js";
import { BridgeShim, newestBuild } from "../src/bridge/shim.js";

const START = { pluginId: "provider-prime", dataDir: "", tempDir: "" };

/** A logic that keeps what it is told, so a test can see what crossed a swap. */
class FakeLogic implements BridgeLogic {
  lines: string[] = [];
  started?: { handover?: boolean };
  restored?: LogicState;
  closed = false;
  stale = 0;
  busy = false;
  constructor(
    readonly name: string,
    private readonly threads: LogicState["threads"] = [],
  ) {}
  handleLine(line: string) {
    this.lines.push(line);
  }
  start(context: { handover?: boolean }) {
    this.started = context;
  }
  idle() {
    return !this.busy;
  }
  state(): LogicState {
    return { setup: [{ method: "initialize", params: { from: this.name } }], threads: this.threads };
  }
  async restore(state: LogicState) {
    this.restored = state;
  }
  async close() {
    this.closed = true;
  }
  warnStale() {
    this.stale++;
  }
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-shim-"));
  announced = undefined;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

let announced: { id: string; module: string } | undefined;
function announce(id: string) {
  announced = { id, module: `/builds/${id}.js` };
}

function setup(
  next: (module: string) => Promise<{ LOGIC_CONTRACT?: number; createLogic?: LogicFactory }>,
  busyMs?: number,
) {
  const v1 = new FakeLogic("v1", [{ method: "thread/resume", params: { threadId: "thr_a" } }]);
  const shim = new BridgeShim({
    factory: () => v1,
    buildId: "one",
    write: () => {},
    load: next,
    newest: () => announced,
    ...(busyMs === undefined ? {} : { busyMs }),
  });
  shim.start({ ...START, dataDir: dir });
  return { v1, shim };
}

describe("the shim swaps the bridge logic without losing the process's threads", () => {
  it("hands the threads over when a newer build is announced and nothing is in flight; the new logic starts as a handover", async () => {
    const v2 = new FakeLogic("v2");
    const { v1, shim } = setup(async () => ({ LOGIC_CONTRACT, createLogic: () => v2 }));
    expect(await shim.handover()).toBe("none");
    announce("two");
    expect(await shim.handover()).toBe("swapped");
    expect(v1.closed).toBe(true);
    expect(v2.started).toMatchObject({ handover: true });
    expect(v2.restored).toEqual({
      setup: [{ method: "initialize", params: { from: "v1" } }],
      threads: [{ method: "thread/resume", params: { threadId: "thr_a" } }],
    });
    expect(await shim.handover()).toBe("none");
  });

  it("waits while a run is in flight, and the old logic keeps getting lines until the swap", async () => {
    const v2 = new FakeLogic("v2");
    const { v1, shim } = setup(async () => ({ LOGIC_CONTRACT, createLogic: () => v2 }));
    announce("two");
    v1.busy = true;
    shim.handleLine("a");
    expect(await shim.handover()).toBe("busy");
    shim.handleLine("b");
    expect(v1.closed).toBe(false);
    v1.busy = false;
    expect(await shim.handover()).toBe("swapped");
    shim.handleLine("c");
    expect(v1.lines).toEqual(["a", "b"]);
    expect(v2.lines).toEqual(["c"]);
  });

  it("lines that arrive during the swap reach the new logic once, in order, and never the old one", async () => {
    const v2 = new FakeLogic("v2");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { v1, shim } = setup(async () => {
      await gate;
      return { LOGIC_CONTRACT, createLogic: () => v2 };
    });
    shim.handleLine("before");
    announce("two");
    const swap = shim.handover();
    shim.handleLine("during-1");
    shim.handleLine("during-2");
    release();
    expect(await swap).toBe("swapped");
    shim.handleLine("after");
    expect(v1.lines).toEqual(["before"]);
    expect(v2.lines).toEqual(["during-1", "during-2", "after"]);
  });

  it("keeps the old logic and says so when the newer build speaks another contract or cannot be loaded", async () => {
    const other = setup(async () => ({ LOGIC_CONTRACT: LOGIC_CONTRACT + 1, createLogic: () => new FakeLogic("v2") }));
    announce("two");
    expect(await other.shim.handover()).toBe("failed");
    expect(other.v1.closed).toBe(false);
    expect(other.v1.stale).toBe(1);

    announced = undefined;
    const broken = setup(async () => {
      throw new Error("no such file");
    });
    announce("two");
    expect(await broken.shim.handover()).toBe("failed");
    expect(broken.v1.closed).toBe(false);
  });

  it("puts the old build back when the new one cannot take the threads over", async () => {
    const v1 = new FakeLogic("v1", [{ method: "thread/resume", params: { threadId: "thr_a" } }]);
    const v1again = new FakeLogic("v1 again");
    const broken = new FakeLogic("v2");
    broken.restore = async () => {
      throw new Error("cannot attach");
    };
    const logics = [v1, v1again];
    const shim = new BridgeShim({
      factory: () => logics.shift()!,
      buildId: "one",
      write: () => {},
      load: async () => ({ LOGIC_CONTRACT, createLogic: () => broken }),
      newest: () => announced,
    });
    shim.start({ ...START, dataDir: dir });
    announce("two");
    expect(await shim.handover()).toBe("failed");
    expect(broken.closed).toBe(true);
    expect(v1again.restored?.threads).toEqual([{ method: "thread/resume", params: { threadId: "thr_a" } }]);
    shim.handleLine("x");
    expect(v1again.lines).toEqual(["x"]);
  });

  it("finds the newest installed build in bb's plugin-host-artifacts, from the plugin's data dir", () => {
    const home = join(dir, "bb");
    const dataDir = join(home, "plugins", "provider-prime", "bridge-data");
    mkdirSync(dataDir, { recursive: true });
    for (const [id, age] of [
      ["old", 100],
      ["new", 10],
      ["empty", 1],
    ] as const) {
      mkdirSync(join(home, "plugin-host-artifacts", "provider-prime", id), { recursive: true });
      if (id === "empty") continue;
      const file = join(home, "plugin-host-artifacts", "provider-prime", id, "host.mjs");
      writeFileSync(file, "");
      const at = new Date(Date.now() - age * 1000);
      utimesSync(file, at, at);
    }
    expect(newestBuild(dataDir, "provider-prime")).toEqual({
      id: "new",
      module: join(home, "plugin-host-artifacts", "provider-prime", "new", "host.mjs"),
    });
    expect(newestBuild(join(dir, "nowhere", "a", "b"), "provider-prime")).toBeUndefined();
  });

  it("tells the threads after the newer build has waited too long for the process to be idle, once", async () => {
    const { v1, shim } = setup(async () => ({ LOGIC_CONTRACT, createLogic: () => new FakeLogic("v2") }), 30);
    announce("two");
    v1.busy = true;
    expect(await shim.handover()).toBe("busy");
    expect(v1.stale).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await shim.handover()).toBe("busy");
    expect(await shim.handover()).toBe("busy");
    expect(v1.stale).toBe(1);
  });

  it("goes back to the build that was running, not the process's first one, when the next build fails", async () => {
    const v1 = new FakeLogic("v1");
    const v2 = new FakeLogic("v2");
    const v2again = new FakeLogic("v2 again");
    const broken = new FakeLogic("v3");
    broken.restore = async () => {
      throw new Error("cannot attach");
    };
    const builds: Record<string, LogicFactory> = {
      "/builds/two.js": () => (v2.started ? v2again : v2),
      "/builds/three.js": () => broken,
    };
    const shim = new BridgeShim({
      factory: () => v1,
      buildId: "one",
      write: () => {},
      load: async (module) => ({ LOGIC_CONTRACT, createLogic: builds[module] }),
      newest: () => announced,
    });
    shim.start({ ...START, dataDir: dir });
    announce("two");
    expect(await shim.handover()).toBe("swapped");
    announce("three");
    expect(await shim.handover()).toBe("failed");
    shim.handleLine("x");
    expect(v2again.lines).toEqual(["x"]);
    expect(v1.lines).toEqual([]);
  });

  it("looks for a newer build once at start, so a build installed while the process was down is not missed", async () => {
    announce("two");
    const v2 = new FakeLogic("v2");
    const { v1 } = setup(async () => ({ LOGIC_CONTRACT, createLogic: () => v2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(v1.closed).toBe(true);
    expect(v2.started).toMatchObject({ handover: true });
  });

  it("swaps a waiting build when the process becomes idle, with no check on a clock", async () => {
    const v2 = new FakeLogic("v2");
    const writes: string[] = [];
    let write!: (line: string) => void;
    const v1 = new FakeLogic("v1");
    const shim = new BridgeShim({
      factory: (io) => ((write = (line: string) => io.write(line)), v1),
      buildId: "one",
      write: (line) => writes.push(line),
      load: async () => ({ LOGIC_CONTRACT, createLogic: () => v2 }),
      newest: () => announced,
    });
    shim.start({ ...START, dataDir: dir });
    announce("two");
    v1.busy = true;
    expect(await shim.handover()).toBe("busy");
    v1.busy = false;
    write("a line bb gets when the run ends");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual(["a line bb gets when the run ends"]);
    expect(v2.started).toMatchObject({ handover: true });
  });
});
