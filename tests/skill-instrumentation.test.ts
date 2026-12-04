// The kernel side of skill rows: the bb module wraps the functions of the skills the bridge names and reports each real call over the socket.
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveBb, type BbHandlers } from "../src/bridge/bb-socket.js";
import type { SkillCallEvent } from "../src/skill-calls.js";

/** The module needs Python 3.10+: the kernel's own interpreter when there is one, else a python3 that is new enough. */
const python = [
  process.env.PRIME_AGENT_KERNEL_PYTHON,
  join(homedir(), ".prime/agent/kernel-venv/bin/python"),
  "python3",
].find(
  (candidate) =>
    candidate !== undefined &&
    spawnSync(candidate, ["-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).status === 0,
);
const root = mkdtempSync(join(tmpdir(), "bb-skill-"));
const events: SkillCallEvent[] = [];
const refuse = () => {
  throw new Error("not used");
};
const handlers: BbHandlers = {
  tools: [],
  call: refuse,
  askUser: refuse,
  askForm: refuse,
  plan: refuse,
  notify: refuse,
  stream: refuse,
  diff: refuse,
  skills: () => ({
    fixture_search: join(root, "pkgs"),
    bb: join(root, "skill"),
    missing_module: join(root, "pkgs"),
    // skills named like standard-library modules: the module that loads under that name is not theirs
    secrets: join(root, "skills", "secrets"),
    json: join(root, "skills", "json"),
  }),
  skillCall: (event) => void events.push(event),
};
let server: ReturnType<typeof serveBb>;
const socket = join(tmpdir(), `bb-skill-${process.pid}.sock`);

beforeAll(() => {
  mkdirSync(join(root, "skill", "src", "bb"), { recursive: true });
  mkdirSync(join(root, "skill", "sessions"), { recursive: true });
  mkdirSync(join(root, "pkgs"), { recursive: true });
  cpSync(new URL("../skill/src/bb/__init__.py", import.meta.url), join(root, "skill", "src", "bb", "__init__.py"));
  writeFileSync(join(root, "skill", "sessions", "t1.json"), JSON.stringify({ socket, threadId: "thr" }));
  writeFileSync(
    join(root, "pkgs", "fixture_search.py"),
    `import asyncio
from dataclasses import dataclass, field


@dataclass
class Result:
    text: str
    citations: list = field(default_factory=list)


def _helper(q):
    return q.upper()


async def search(query, limit=3):
    """Search."""
    await asyncio.sleep(0.01)
    return Result(text=f"found {_helper(query)}")


async def outer(q):
    return await search(q)


def lookup(q):
    return f"sync {q}"


async def boom():
    raise ValueError("bad")


def gen():
    yield 1
`,
  );
  mkdirSync(join(root, "fake", "rlm"), { recursive: true });
  writeFileSync(join(root, "fake", "rlm", "__init__.py"), "");
  writeFileSync(
    join(root, "fake", "rlm", "repl.py"),
    "def _compile_cell(code, filename):\n    return (code, filename)\n\n\ndef current_cell_id():\n    return None\n",
  );
  writeFileSync(
    join(root, "pkgs", "hostile.py"),
    `class Evil:
    def __call__(self):
        return 1

    @property
    def __module__(self):
        raise RuntimeError("no module")


evil = Evil()


class BadResult:
    @property
    def text(self):
        raise RuntimeError("no text")

    def __repr__(self):
        raise RuntimeError("no repr")


def bad_result():
    return BadResult()


def good(x):
    return x + 1
`,
  );
  server = serveBb(socket, {
    ...handlers,
    skills: () => ({ fixture_search: join(root, "pkgs"), hostile: join(root, "pkgs") }),
  });
});
afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const script = `
import asyncio, inspect, json, sys, time
sys.path[:0] = [${JSON.stringify(join(root, "skill", "src"))}, ${JSON.stringify(join(root, "pkgs"))}]
import fixture_search as fs
import secrets, json as jsonmod
signature = inspect.signature(fs.search)
raw_lookup = fs.lookup
generator = fs.gen
import bb
bb._instrument_skills()
out = {}
out["signature"] = inspect.signature(fs.search) == signature
out["name"] = fs.search.__name__ == "search" and fs.search.__doc__ == "Search."
out["generator_untouched"] = fs.gen is generator
out["class_untouched"] = inspect.isclass(fs.Result)
out["stdlib_untouched"] = not getattr(secrets.token_hex, "__bb_instrumented__", False) and not getattr(jsonmod.dumps, "__bb_instrumented__", False)
async def main():
    results = await asyncio.gather(*(fs.search(f"q{i}", limit=2) for i in range(5)))
    out["gather"] = [r.text for r in results]
    out["token"] = len(secrets.token_hex(8)) + len(jsonmod.dumps({"a": 1}))
    out["loop"] = [fs.lookup(f"l{i}") for i in range(2)]
    out["nested"] = (await fs.outer("n")).text
    try:
        await fs.boom()
    except ValueError as error:
        out["raised"] = str(error)
    n = 3000
    t = time.perf_counter()
    for _ in range(n):
        raw_lookup("x")
    raw = time.perf_counter() - t
    t = time.perf_counter()
    for _ in range(n):
        fs.lookup("x")
    wrapped = time.perf_counter() - t
    out["overhead_us"] = (wrapped - raw) / n * 1e6
asyncio.run(main())
deadline = time.time() + 20
while not bb._EVENTS.empty() and time.time() < deadline:
    time.sleep(0.05)
time.sleep(0.3)
print(json.dumps(out))
`;

describe.skipIf(python === undefined)("the bb module reports calls to the skills the bridge names", () => {
  it("reports every real call once, nested calls not at all, and changes nothing for the caller", async () => {
    // Asynchronous: this process serves the socket the script talks to.
    const run = await promisify(execFile)(python!, ["-c", script], {
      env: { ...process.env, RLM_SESSION_ID: "t1" },
      timeout: 60_000,
    });
    expect(run.stderr).toBe("");
    const out = JSON.parse(run.stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(out).toMatchObject({
      signature: true,
      name: true,
      generator_untouched: true,
      class_untouched: true,
      stdlib_untouched: true,
      token: 16 + 8,
      gather: ["found Q0", "found Q1", "found Q2", "found Q3", "found Q4"],
      loop: ["sync l0", "sync l1"],
      nested: "found N",
      raised: "bad",
    });
    console.log(`skill call overhead: ${(out.overhead_us as number).toFixed(1)} us per call`);
    expect(out.overhead_us as number).toBeLessThan(300);

    const by = (fn: string) => events.filter((e) => e.fn === fn);
    const searches = by("search").filter((e) => e.phase === "start");
    expect(searches.map((e) => e.args)).toEqual(
      expect.arrayContaining([
        { query: "q0", limit: "2" },
        { query: "q4", limit: "2" },
      ]),
    );
    expect(searches.filter((e) => e.args?.query?.startsWith("q"))).toHaveLength(5);
    // `outer` is one call; the `search` it makes inside is not reported again
    expect(by("outer").map((e) => e.phase)).toEqual(["start", "end"]);
    expect(searches.some((e) => e.args?.query === "n")).toBe(false);
    for (const e of events.filter((x) => x.phase === "start")) {
      expect(events.filter((x) => x.id === e.id).map((x) => x.phase)).toEqual(["start", "end"]);
    }
    expect(by("search").find((e) => e.phase === "end")).toMatchObject({ result: expect.stringMatching(/^found Q\d$/) });
    expect(by("boom").find((e) => e.phase === "end")).toMatchObject({ error: "ValueError: bad" });
    expect(by("lookup").find((e) => e.phase === "start")?.args).toEqual({ q: "l0" });
    expect(by("gen")).toEqual([]);
    // nothing of a stdlib module is ever reported, whatever the skill is called
    expect(events.filter((e) => e.skill === "secrets" || e.skill === "json" || e.fn === "token_hex")).toEqual([]);
    expect(events.every((e) => e.skill === "fixture_search")).toBe(true);
  }, 90_000);
});

const hostileScript = `
import sys, time, json, queue
sys.path[:0] = [${JSON.stringify(join(root, "skill", "src"))}, ${JSON.stringify(join(root, "pkgs"))}, ${JSON.stringify(join(root, "fake"))}]
import hostile
import bb
from rlm import repl
out = {}
out["hooked"] = hasattr(repl._compile_cell, "__wrapped__")
bb._instrument_skills()
out["good"] = hostile.good(1)
out["good_wrapped"] = getattr(hostile.good, "__bb_instrumented__", False)
result = hostile.bad_result()
time.sleep(0.3)
out["bad_result_returned"] = type(result).__name__
def boom():
    raise RuntimeError("attach failed")
bb._instrument_skills = boom
out["compile"] = list(repl._compile_cell("code", "f"))
bb._instrument_skills = lambda: None
bb._EVENTS = queue.Queue()
bb._QUEUE_MAX = 5
bb._sender = object()
started = time.perf_counter()
values = [hostile.good(i) for i in range(500)]
queued = list(bb._EVENTS.queue)
out["bounded"] = [values == [i + 1 for i in range(500)], len(queued) <= 6, time.perf_counter() - started < 2]
out["whole_calls"] = [e["phase"] for e in queued] == ["start", "end"] * (len(queued) // 2)
time.sleep(0.3)
print(json.dumps(out))
`;

describe.skipIf(python === undefined)("instrumentation cannot break a cell", () => {
  it("skips what it cannot wrap, keeps a successful call successful, survives a failing attach and drops whole calls, never half of one, when the bridge lags", async () => {
    const run = await promisify(execFile)(python!, ["-c", hostileScript], {
      env: { ...process.env, RLM_SESSION_ID: "t1" },
      timeout: 60_000,
    });
    const out = JSON.parse(run.stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(out).toMatchObject({
      hooked: true,
      good: 2,
      good_wrapped: true,
      bad_result_returned: "BadResult",
      compile: ["code", "f"],
      bounded: [true, true, true],
      whole_calls: true,
    });
    expect(events.find((e) => e.fn === "bad_result" && e.phase === "end")).toMatchObject({ error: "result not shown" });
    // said once on the kernel's stderr, not in the cell
    expect(run.stderr.match(/no skill rows for hostile\.evil/g)).toHaveLength(1);
  }, 90_000);
});
