import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    private readonly attached: LogicState["threads"] = [],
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
    return { setup: [{ method: "initialize", params: { from: this.name } }], threads: this.attached };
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

/** A logic that serves threads one by one, as the real one does. */
class ThreadLogic extends FakeLogic {
  served = new Map<string, boolean>();
  write: (line: string) => void = () => {};
  taken: string[] = [];
  threads() {
    return [...this.served].map(([thread, idle]) => ({ thread, idle }));
  }
  async takeThread(thread: string) {
    if (!this.served.get(thread)) return undefined;
    this.served.delete(thread);
    this.taken.push(thread);
    return [{ method: "thread/resume", params: { threadId: thread } }];
  }
  async restore(state: LogicState) {
    this.restored = state;
    for (const a of state.threads) this.served.set((a.params as { threadId: string }).threadId, true);
  }
  handleLine(line: string) {
    super.handleLine(line);
    const msg = JSON.parse(line) as { method?: string; params?: { threadId?: string } };
    if (msg.method === "thread/start" && msg.params?.threadId) this.served.set(msg.params.threadId, true);
  }
}

describe("the shim moves threads one at a time when the logic can", () => {
  const line = (msg: object) => JSON.stringify(msg);
  function perThread() {
    const out: string[] = [];
    const v1 = new ThreadLogic("v1");
    const v2 = new ThreadLogic("v2");
    let write1!: (line: string) => void;
    let write2!: (line: string) => void;
    const shim = new BridgeShim({
      factory: (io) => ((write1 = (l: string) => io.write(l)), v1),
      buildId: "one",
      write: (l) => out.push(l),
      load: async () => ({ LOGIC_CONTRACT, createLogic: (io) => ((write2 = (l: string) => io.write(l)), v2) }),
      newest: () => announced,
    });
    shim.start({ ...START, dataDir: dir });
    return { shim, v1, v2, out, write1: (l: string) => write1(l), write2: (l: string) => write2(l) };
  }
  it("starts the newer logic beside the older one, moves an idle thread at once and a busy one when it becomes idle, then closes the older logic", async () => {
    const { shim, v1, v2 } = perThread();
    shim.handleLine(line({ method: "thread/start", params: { threadId: "a" } }));
    shim.handleLine(line({ method: "thread/start", params: { threadId: "b" } }));
    v1.served.set("b", false);
    announce("two");
    expect(await shim.handover()).toBe("busy");
    expect(v1.taken).toEqual(["a"]);
    expect(v1.closed).toBe(false);
    shim.handleLine(line({ method: "turn/start", params: { threadId: "a" } }));
    shim.handleLine(line({ method: "turn/start", params: { threadId: "b" } }));
    expect(v1.lines.map((l) => JSON.parse(l).params.threadId)).toEqual(["a", "b", "b"]);
    expect(v2.lines.map((l) => JSON.parse(l).params.threadId)).toEqual(["a"]);
    // b's run ends: it moves at its own idle moment
    v1.served.set("b", true);
    shim.handleLine(line({ method: "turn/steer", params: { threadId: "b" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(v1.taken).toEqual(["a", "b"]);
    expect(v1.closed).toBe(true);
    shim.handleLine(line({ method: "turn/start", params: { threadId: "b" } }));
    expect(v2.lines.map((l) => JSON.parse(l).method)).toEqual(["turn/start", "turn/start"]);
  });

  it("rechecks an idle edge reported while another thread is being restored", async () => {
    const { shim, v1, v2, write1 } = perThread();
    // The scan sees the long-lived thread busy, then waits for another thread to restore.
    v1.served.set("long-lived", false);
    v1.served.set("other", true);
    let restoring!: () => void;
    const started = new Promise<void>((resolve) => (restoring = resolve));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    const restore = v2.restore.bind(v2);
    v2.restore = async (state) => {
      if (state.threads.length) {
        restoring();
        await gate;
      }
      await restore(state);
    };
    announce("two");
    const swap = shim.handover();
    await started;
    v1.served.set("long-lived", true);
    write1(line({ method: "thread/delta" }));
    resume();
    await swap;
    await vi.waitFor(() => expect(v2.served.has("long-lived")).toBe(true));
    await shim.close();
  });

  it("sends a new thread to the newest logic and tags each logic's requests so the answers find their way back", async () => {
    const { shim, v1, v2, out, write1, write2 } = perThread();
    announce("two");
    shim.handleLine(line({ method: "thread/start", params: { threadId: "busy" } }));
    v1.served.set("busy", false);
    await shim.handover();
    shim.handleLine(line({ method: "thread/start", params: { threadId: "fresh" } }));
    expect(v2.lines).toHaveLength(1);
    write1(line({ jsonrpc: "2.0", id: "7", method: "item/tool/call", params: {} }));
    write2(line({ jsonrpc: "2.0", id: "7", method: "item/tool/call", params: {} }));
    expect(out.map((l) => JSON.parse(l).id)).toEqual(["0~7", "1~7"]);
    shim.handleLine(line({ jsonrpc: "2.0", id: "1~7", result: { ok: 2 } }));
    shim.handleLine(line({ jsonrpc: "2.0", id: "0~7", result: { ok: 1 } }));
    expect(JSON.parse(v2.lines.at(-1)!)).toEqual({ jsonrpc: "2.0", id: "7", result: { ok: 2 } });
    expect(JSON.parse(v1.lines.at(-1)!)).toEqual({ jsonrpc: "2.0", id: "7", result: { ok: 1 } });
    // a response to a request answered by bb, from the logic that asked first, answers with the same id
    write2(line({ jsonrpc: "2.0", id: "bb-9", result: {} }));
    expect(JSON.parse(out.at(-1)!).id).toBe("bb-9");
  });

  it("holds the lines of a thread that is moving and gives them to the new logic in order", async () => {
    const { shim, v1, v2 } = perThread();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    shim.handleLine(line({ method: "thread/start", params: { threadId: "a" } }));
    const take = v1.takeThread.bind(v1);
    v1.takeThread = async (thread) => {
      await gate;
      return take(thread);
    };
    announce("two");
    const swap = shim.handover();
    await new Promise((resolve) => setTimeout(resolve, 10));
    shim.handleLine(line({ method: "turn/start", params: { threadId: "a", n: 1 } }));
    shim.handleLine(line({ method: "turn/start", params: { threadId: "a", n: 2 } }));
    release();
    await swap;
    expect(v1.lines.map((l) => JSON.parse(l).method)).toEqual(["thread/start"]);
    expect(v2.lines.map((l) => JSON.parse(l).params.n)).toEqual([1, 2]);
  });

  it("loads a build that was announced while the previous one was being loaded", async () => {
    const out: string[] = [];
    const v1 = new ThreadLogic("v1"),
      v2 = new ThreadLogic("v2"),
      v3 = new ThreadLogic("v3");
    const shim = new BridgeShim({
      factory: () => v1,
      buildId: "one",
      write: (l) => out.push(l),
      load: async (module) => {
        if (module.includes("two")) announce("three");
        return { LOGIC_CONTRACT, createLogic: () => (module.includes("two") ? v2 : v3) };
      },
      newest: () => announced,
    });
    shim.start({ ...START, dataDir: dir });
    announce("two");
    await shim.handover();
    shim.handleLine(line({ method: "thread/start", params: { threadId: "fresh" } }));
    expect(v3.served.has("fresh")).toBe(true);
    expect(v2.served.has("fresh")).toBe(false);
  });

  it("tells only the logics older than the newest build, and only about a build still waiting", async () => {
    const v1 = new ThreadLogic("v1");
    const v2 = new ThreadLogic("v2");
    const shim = new BridgeShim({
      factory: () => v1,
      buildId: "one",
      write: () => {},
      load: async () => ({ LOGIC_CONTRACT, createLogic: () => v2 }),
      newest: () => announced,
      busyMs: 20,
    });
    shim.start({ ...START, dataDir: dir });
    shim.handleLine(line({ method: "thread/start", params: { threadId: "busy" } }));
    v1.served.set("busy", false);
    announce("two");
    await shim.handover();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(v1.stale).toBe(1);
    expect(v2.stale).toBe(0);
  });

  it("tells the threads that have not moved, once, that they move by themselves, never to send a message", async () => {
    const out: string[] = [];
    const v1 = new ThreadLogic("v1");
    const shim = new BridgeShim({
      factory: () => v1,
      buildId: "one",
      write: (l) => out.push(l),
      load: async () => ({ LOGIC_CONTRACT, createLogic: () => new ThreadLogic("v2") }),
      newest: () => announced,
      busyMs: 20,
    });
    shim.start({ ...START, dataDir: dir });
    v1.served.set("busy", false);
    announce("two");
    await shim.handover();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(v1.stale).toBe(1);
  });
});
