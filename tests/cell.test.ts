import { fileURLToPath } from "node:url";
import { readSkillInfo, skillInfo } from "../src/skill-meta.js";
// The cell card port, checked against the cases of prime's pa-tui tool_card/ipython/tests.rs and the TypeScript preview golden corpus.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  cellView,
  type SkillInfo,
  prettyResult,
  askTitle,
  classifyCell,
  formatDuration,
  readBackgroundShell,
  literalBashCommands,
  renderOutput,
} from "../src/cell.js";
import type { CellDetails, CellStatus } from "../src/cell.js";
import {
  previewBashCommand,
  previewIpythonCode,
  previewPythonCode,
  pythonStatementLines,
} from "../src/code-preview.js";

const cell = (code: string, details?: CellDetails, status: CellStatus = "completed", text?: string) =>
  cellView({ code, details, status, text });

describe("code preview", () => {
  // Byte-identical to prime-agent 0.10.7 crates/pa-tui/tests/golden/preview.json (golden_tests.rs: recorded from the TypeScript tools, the Rust TUI must match it), so this pins the TUI, not our own output.
  const corpus = JSON.parse(readFileSync(new URL("./fixtures/code-preview-golden.json", import.meta.url), "utf8")) as {
    caseCount: number;
    cases: { input: string; bash: unknown; ipython: unknown }[];
  };
  it("matches the TypeScript golden corpus", () => {
    expect(corpus.cases).toHaveLength(corpus.caseCount);
    for (const c of corpus.cases) {
      expect(previewBashCommand(c.input), c.input).toEqual(c.bash);
      expect(previewIpythonCode(c.input), c.input).toEqual(c.ipython);
    }
  });
  it("prefers mutation lines, heredoc bodies, file operations and literal bash() calls", () => {
    expect(previewBashCommand("echo start && git commit -m x && ls").text).toBe("git commit -m x");
    expect(previewBashCommand("python3 <<'EOF'\nprint('hi')\nEOF").text).toBe("print('hi')");
    expect(previewPythonCode("p = Path('src/a.ts')\nprint('x')\np.write_text('data')").text).toBe("write src/a.ts");
    expect(previewPythonCode("print('x')\nawait bash(\"git status --porcelain\")")).toEqual({
      language: "bash",
      text: "git status --porcelain",
    });
    const lines = pythonStatementLines('x = """\na\nb\n"""\nrun(1)');
    expect(lines[0]).toBe('x = """');
    expect(lines[3]!.trim()).toBe("");
    expect(lines[4]).toBe("run(1)");
  });
});

describe("cell summary line (ipython/tests.rs)", () => {
  it("done cell", () => {
    const view = cell("print('visual parity ok')", { status: "ok", durationMs: 2, stdout: "visual parity ok\n" });
    expect(view.kind).toBe("python");
    expect(view.presentation).toEqual({
      label: { pending: "Running", completed: "Ran" },
      icon: { glyph: "Code" },
      title: "print('visual parity ok') · ↑ 1 ↓ 1 lines · 2ms",
    });
    expect(view.item).toEqual({
      type: "tool",
      tool: "python_repl",
      args: { code: "print('visual parity ok')" },
      result: "visual parity ok",
      durationMs: 2,
    });
  });
  it("a spawn whose brief mentions agent_message.send is a spawn, not a message; the calls decide, not text inside strings", () => {
    const brief =
      "h = await rlm.spawn('Reply to your parent with agent_message.send(\"pong\")', name='kid')\nprint(h.name)";
    expect(cell(brief, {}).kind).toBe("spawn");
    const send = "x = '''see\nrlm.collect()'''\nawait agent_message.send('hi', receiver_role='parent')";
    expect(cell(send, {}).kind).toBe("agentMessage");
    expect(cell("# await agent_message.send('x')\nprint(1)", {}).kind).toBe("python");
  });
  it("a failed agent_message.send reads Failed with the error, whatever the cell's kind", () => {
    const view = cell("await agent_message.send('hi', receiver_role='parent')", {
      status: "error",
      error: { ename: "RuntimeError", evalue: "No parent matches the current agent" },
    });
    expect(view.kind).toBe("agentMessage");
    expect(view.presentation.label).toEqual({ pending: "Messaging", completed: "Failed" });
    expect(view.presentation.title).toMatch(/agent_message\.send.* · RuntimeError$/);
  });
  it("a cell the kernel reports as errored is Failed even when the call returned", () => {
    const view = cell("1/0", { status: "error", error: { ename: "ZeroDivisionError" } }, "completed");
    expect(view.presentation).toMatchObject({
      label: { pending: "Running", completed: "Failed" },
      title: "1/0 · ZeroDivisionError",
    });
  });
  it("error cell names the exception and carries the summary as the detail", () => {
    const view = cell(
      "raise ValueError('boom')",
      { status: "error", error: { ename: "ValueError", evalue: "boom", traceback: [] } },
      "failed",
    );
    expect(view.presentation.title).toBe("raise ValueError('boom') · ValueError");
    expect(view.presentation.detail).toBe("ValueError: boom");
    expect(view.item).toMatchObject({ error: "ValueError: boom", result: "ValueError: boom" });
  });
  it("expanded output: stdout then the traceback", () => {
    expect(
      renderOutput({ code: "for i in range(3):\n    print(i)", status: "completed", details: { stdout: "0\n1\n2\n" } }),
    ).toBe("0\n1\n2");
    const traceback = ["Traceback (most recent call last):", "ValueError: boom"];
    const view = cell(
      "raise ValueError('boom')",
      { status: "error", error: { ename: "ValueError", evalue: "boom", traceback } },
      "failed",
    );
    expect(view.output).toBe(traceback.join("\n"));
  });
  it("a traceback in the text blocks splits into output and traceback when no structured fields exist", () => {
    const view = cell(
      "boom()",
      { status: "error" },
      "failed",
      "before\nTraceback (most recent call last):\n  File x\nValueError: boom",
    );
    expect(view.output).toBe("before\nTraceback (most recent call last):\n  File x\nValueError: boom");
    expect(view.presentation.detail).toBe("ValueError: boom");
    expect(view.presentation.title).toBe("boom()");
    expect(view.presentation.label).toEqual({ pending: "Running", completed: "Failed" });
  });
  it("running cell: no output yet, counts the input lines", () => {
    const view = cell("time.sleep(2)", undefined, "running");
    expect(view.presentation.title).toBe("time.sleep(2) · ↑ 1 lines");
    expect(view.item).toEqual({ type: "tool", tool: "python_repl", args: { code: "time.sleep(2)" } });
    expect(view.output).toBe("");
  });
  it("aborted cell keeps its shape and reports no output", () => {
    const view = cell("h = bash('sleep 0.1')", undefined, "interrupted");
    expect(view.item.type).toBe("command");
    expect(view.output).toBe("");
  });
  it("no output placeholder", () => {
    expect(cell("x = 1", { status: "ok", durationMs: 4 }).output).toBe("no output");
    expect(cell("x = 1", { status: "ok", durationMs: 4 }).presentation.title).toBe("x = 1 · ↑ 1 lines · 4ms");
  });
  it("%%bash cell renders as a command", () => {
    const view = cell("%%bash\necho hi", { status: "ok", durationMs: 8, stdout: "hi\n" });
    expect(view.kind).toBe("bash");
    expect(view.item).toEqual({ type: "command", command: "echo hi", cwd: "", aggregatedOutput: "hi", durationMs: 8 });
    expect(view.presentation).toEqual({
      label: { pending: "Running command", completed: "Ran command" },
      icon: { glyph: "Terminal" },
      title: "echo hi",
    });
  });
  it("bash-dominated cell renders as a command titled by the bash preview", () => {
    const code = 'r = await bash("""\ncd crates/pa-tui\ncargo test -p pa-tui\n""")\nprint(r.output)';
    const view = cell(code, {
      status: "ok",
      durationMs: 2,
      stdout: "ok\n",
      bashCommands: { first: "\ncd crates/pa-tui\ncargo test -p pa-tui\n", count: 3, lines: 4 },
    });
    expect(view.kind).toBe("bash");
    expect(view.item).toEqual({
      type: "command",
      command: "\ncd crates/pa-tui\ncargo test -p pa-tui\n",
      cwd: "",
      aggregatedOutput: "ok",
      durationMs: 2,
    });
    expect(view.presentation.title).toBe("cargo test -p pa-tui · +2 more");
  });
  it('triple-quoted, escaped and multi-line bash commands keep their text (the Prime system prompt tells agents to write bash("""..."""))', () => {
    expect(literalBashCommands('bash("""echo hi""")')).toEqual(["echo hi"]);
    expect(literalBashCommands("bash('echo a\\nb')")).toEqual(["echo a\nb"]);
    expect(literalBashCommands('h = await bash("""\nset -e\necho "x y"\n""")')).toEqual(['\nset -e\necho "x y"\n']);
    expect(literalBashCommands("rlm.bash('ls')")).toEqual(["ls"]);
    const view = cell('bash("""echo hi""")', { status: "ok", bashCommands: { first: "echo hi", count: 1, lines: 1 } });
    expect(view.item).toMatchObject({ type: "command", command: "echo hi" });
    expect(view.presentation.title).toBe("echo hi");
    // the daemon's own extraction wins once the cell settled
    expect(cell("bash(cmd)", { status: "ok", bashCommands: { first: "ls -la", count: 1, lines: 1 } }).kind).toBe(
      "python",
    );
  });
  it("a background handle repr keeps a triple-quoted or escaped command", () => {
    expect(readBackgroundShell("<BashHandle pid=5 running command='echo a\\nb'>")).toEqual({ command: "echo a\nb" });
    expect(readBackgroundShell('<BashHandle pid=5 exit_code=1 command="say \\"hi\\"">')).toEqual({
      exitCode: 1,
      command: 'say "hi"',
    });
  });
  it("bash minority cell stays python", () => {
    const code = 'async def sh(cmd):\n    return await bash(cmd)\nr = await sh("ls")\nprint(r.pid)';
    const view = cell(code, {
      status: "ok",
      durationMs: 5,
      stdout: "0\n",
      bashCommands: { first: "ls", count: 1, lines: 1 },
    });
    expect(view.kind).toBe("python");
    expect(view.presentation.title).toBe('r = await sh("ls") · ↑ 4 ↓ 1 lines · 5ms');
  });
  it("background shell: `cell` duration label, exit code from the handle repr", () => {
    const code = "h = bash('sleep 0.1')";
    expect(literalBashCommands(code)).toEqual(["sleep 0.1"]);
    const running = cell(code, {
      status: "ok",
      durationMs: 12,
      result: "<BashHandle pid=421 running command='sleep 0.1'>",
    });
    expect(running.item).toEqual({ type: "command", command: "sleep 0.1", cwd: "", durationMs: 12 });
    expect(running.presentation.title).toBe("sleep 0.1");
    const exited = cell(code, {
      status: "ok",
      durationMs: 12,
      result: "<BashHandle pid=421 exit_code=1 command='sleep 0.1'>",
    });
    expect(exited.item).toMatchObject({ type: "command", exitCode: 1 });
    expect(readBackgroundShell("<BashHandle pid=0 running command='x'>")).toBeUndefined();
    const awaited = cell("r = await bash('false')\nr", {
      status: "ok",
      result: "BashResult(exit_code=1, output='', duration=0.01)",
    });
    expect(awaited.item).toMatchObject({ type: "command", command: "false", exitCode: 1 });
  });
  it("a plain python cell that launches a background shell keeps the TUI's `cell` duration and exit markers; the handle repr is not output", () => {
    const code = "import os\nos.chdir('/tmp')\nprint(1)\nprint(2)\nh = bash('sleep 0.1')\nprint(h.pid)";
    expect(classifyCell(code)).toBe("python");
    const view = cell(code, {
      status: "ok",
      durationMs: 12,
      stdout: "1\n2\n7\n",
      result: "<BashHandle pid=421 exit_code=1 command='sleep 0.1'>",
    });
    expect(view.presentation.title).toBe("bash · sleep 0.1 · ↑ 6 ↓ 3 lines · cell 12ms · exit 1");
  });
  it("edit-only cell is suppressed (its file change is the row), the confirmation hidden from the output; a mixed cell is an ordinary one", () => {
    const view = cell("await edit.run('src/app.py', 'x = 1', 'x = 2')", {
      status: "ok",
      durationMs: 5,
      result: "'Edited src/app.py'",
      diffs: [{ path: "src/app.py", diff: "-10 x = 1\n+10 x = 2\n 11 y = 3\n    ..." }],
    });
    expect(view.kind).toBe("edit");
    expect(view.presentation).toMatchObject({ label: { pending: "Running", completed: "Ran" }, suppress: true });
    expect(view.output).toBe("");
    expect(view.item).toEqual({
      type: "tool",
      tool: "python_repl",
      args: { code: "await edit.run('src/app.py', 'x = 1', 'x = 2')" },
      durationMs: 5,
    });
    expect(
      cell('await edit(path="pkg/file.py", old_str=old, new_str=new)', undefined, "running").presentation.suppress,
    ).toBe(true);
    const mixed = cell("n = compute()\nawait edit(path='a/z.py', old_str=old, new_str=new)", {
      status: "ok",
      diffs: [{ path: "/a/z.py", diff: "" }],
    });
    expect(mixed.presentation.suppress).toBeUndefined();
    expect(mixed.presentation.label).toEqual({ pending: "Running", completed: "Ran" });
    expect(mixed.presentation.title).not.toContain("Edited");
    expect(mixed.presentation.title).toContain("↑ 2 lines");
    const failed = cell("await edit(path='a/z.py', old_str=old, new_str=new)", {
      status: "error",
      error: { ename: "ValueError" },
    });
    expect(failed.presentation.suppress).toBe(true);
  });
  it("agent message receipt: the counterpart and the delivery status, the receipt dict hidden from the output", () => {
    const sent = {
      id: "agentmsg_1",
      message: "Ping.\nThen report back.",
      deliveryStatus: "delivered",
      receiverRole: "parent",
      target: { activeSessionId: "worker-active", sessionId: "worker-session", sessionName: "Worker" },
    };
    const receipt = "{'id': 'agentmsg_1', 'source': 'agent_message', 'deliveryStatus': 'delivered'}";
    const view = cell('await agent_message.send("Ping.", receiver_role="parent")', {
      status: "ok",
      durationMs: 3,
      result: receipt,
      sentAgentMessages: [sent],
    });
    expect(view.kind).toBe("agentMessage");
    expect(view.presentation).toMatchObject({
      label: { pending: "Messaging", completed: "To parent" },
      icon: { glyph: "Sent" },
      title: "\u00b7 Ping.",
    });
    expect(JSON.parse(view.presentation.detail!.slice("prime-sent:".length))).toEqual([
      { to: "parent", text: "Ping.\nThen report back.", role: "parent", delivered: true },
    ]);
    expect(view.output).toBe("");
    const queued = cell("await agent_message.send('Ping.', receiver_role='child')", {
      status: "ok",
      sentAgentMessages: [
        {
          id: "agentmsg_2",
          message: "Ping.",
          deliveryStatus: "queued",
          target: { activeSessionId: "worker-active", sessionId: "s" },
        },
      ],
    });
    expect(queued.presentation.title).toBe("\u00b7 Ping.");
    expect(queued.presentation.badge).toMatchObject({ label: "waiting", tone: "neutral" });
    expect(view.presentation.badge).toBeUndefined();
    expect(
      cell("agent_message.send('x', receiver_role='child', receiver_name='worker')", undefined, "running").presentation
        .title,
    ).toBe("worker");
    const malformed = cell("await agent_message.send(m, receiver_role='parent')", {
      status: "ok",
      sentAgentMessages: [{ id: "agentmsg_4" }, { message: 1 as unknown as string }],
    });
    expect(malformed.presentation.title).toBe("parent");
  });
  it("a cell that only asks for a refinement is hidden unless it failed; a refinement with other work stays", () => {
    expect(cell('await refine.run("tidy memory")', { status: "ok" }).presentation.suppress).toBe(true);
    expect(cell('import x\nawait refine.run("tidy")\nprint(1)', { status: "ok" }).presentation.suppress).toBe(true);
    expect(
      cell('await refine.run("t")', { status: "error", error: { ename: "E" } }).presentation.suppress,
    ).toBeUndefined();
    expect(cell('await refine.run("t")\nx = compute()', { status: "ok" }).presentation.suppress).toBeUndefined();
  });
  it("a cell is titled by what it does, not by ending the turn, reading the inbox or sleeping", () => {
    const mixed = "report = await build_report('x')\nawait rlm.end_turn()";
    expect(cell(mixed, { status: "ok", durationMs: 5 }).presentation.title).toContain("build_report");
    expect(cell(mixed, { status: "ok", durationMs: 5 }).presentation.suppress).toBeUndefined();
  });
  it("a cell that only waits is hidden under ten seconds, and above it reads Waited with the time", () => {
    const wait = "import asyncio\nawait asyncio.sleep(30)\nprint(h.poll())\nmsgs = await rlm.inbox.read()";
    expect(cell(wait, { status: "ok", durationMs: 2000, stdout: "None\n" }).presentation.suppress).toBe(true);
    const long = cell(wait, { status: "ok", durationMs: 125_000, stdout: "None\n" });
    expect(long.presentation).toMatchObject({
      label: { pending: "Waiting", completed: "Waited" },
      icon: { glyph: "Clock" },
    });
    expect(long.presentation.suppress).toBeUndefined();
    expect(cell(wait, { status: "error", error: { ename: "E" } }).presentation.suppress).toBeUndefined();
  });
  it("plumbing noise leaves the output, and the instructions to the model about a backgrounded cell become one line", () => {
    const out = cell("x = 1\nawait rlm.end_turn()", {
      status: "ok",
      stdout: "1\n",
      result: "{'endedTurn': True}",
    }).output;
    expect(out).toBe("1");
    const bg = cell("import time\ntime.sleep(60)\nprint(1)", {
      status: "ok",
      stdout:
        "The cell outlived this call's 5s wait budget; the cell was auto-backgrounded (cell d45e1d9b-1) and keeps running \u2014 nothing was killed. Answer the incoming message or continue the turn: a new cell can run while it waits. The user can cancel backgrounded work; a cell that ignores the cancel's interrupt has its kernel retired, which may lose unsnapshotted state.",
    }).output;
    expect(bg).toBe("Moved to background \u2014 still running");
  });
  it("record calls read as one line and labelled rows, not as the reprs Prime returns", () => {
    const rows = cell("print(await rlm.collect())", {
      status: "ok",
      stdout:
        "[RLMChildResult(rlm_child_id='sub-1', session_name='kid-a', session_dir=PosixPath('/x/sub-1'), status='done', settled=True, answer_preview='Done. Sent.', answer_text='Done.', error=None, duration_ms=4100, tool_use_count=1), RLMChildResult(rlm_child_id='sub-2', session_name='r39-launch', session_dir=PosixPath('/x/sub-2'), status='running', settled=False, answer_preview=None, answer_text=None, error=None, duration_ms=7380000, tool_use_count=9)]\n",
    });
    expect(rows.presentation).toMatchObject({
      label: { completed: "Subagents" },
      icon: { glyph: "UserRound" },
      title: "\u00b7 kid-a done \u00b7 r39-launch running",
    });
    expect(rows.output).toBe("kid-a  done  4s  Done. Sent.\nr39-launch  running  2h 03m");
    const beat = cell('hb = await rlm_heartbeat.create("noop", interval="1h", label="q-beat")\nprint(hb)', {
      status: "ok",
      stdout:
        "{'heartbeat': {'id': 'd5fa', 'status': 'active', 'label': 'q-beat', 'schedule': {'kind': 'cron', 'expression': '0 * * * *'}, 'next_run_at': '2026-12-04T12:00:00.000Z'}}\n",
    });
    expect(beat.presentation).toMatchObject({
      label: { completed: "Scheduled heartbeat" },
      title: "\u00b7 q-beat \u00b7 0 * * * *",
    });
    expect(beat.output).toBe("Heartbeat: q-beat\nSchedule: 0 * * * *\nNext run: 2026-12-04T12:00:00.000Z");
    expect(
      cell('await rlm_heartbeat.delete("d5fa")', { status: "ok", result: "{'heartbeat': {'label': 'q-beat'}}" })
        .presentation,
    ).toMatchObject({
      label: { completed: "Removed heartbeat" },
      title: "\u00b7 q-beat",
    });
    expect(cell('await goal.create("Ship the thing")', { status: "ok" }).presentation).toMatchObject({
      label: { completed: "Set goal" },
      title: "\u00b7 Ship the thing",
    });
    expect(cell("await goal.complete()", { status: "ok" }).presentation.label.completed).toBe("Goal complete");
    expect(
      cell('rlm.harness.create_memory("scratch note", "body", id="n")', { status: "ok" }).presentation,
    ).toMatchObject({
      label: { completed: "Saved memory" },
      title: "\u00b7 scratch note (local)",
    });
    expect(cell('await rlm.delete_subagent("kid-a")', { status: "ok" }).presentation).toMatchObject({
      label: { completed: "Deleted subagent" },
      title: "\u00b7 kid-a",
    });
    expect(
      cell('print(compact.run("x"))', {
        status: "ok",
        stdout: "{'scheduled': False, 'reason': 'session is too short to compact'}\n",
      }).presentation,
    ).toMatchObject({
      label: { completed: "Compaction not scheduled" },
      title: "\u00b7 session is too short to compact",
    });
    // other work in the cell, or a failure, keeps the raw row
    expect(cell('await goal.create("x")\nrun_everything()', { status: "ok" }).presentation.label.completed).toBe("Ran");
    expect(
      cell("print(await rlm.collect())", { status: "ok", stdout: "unrecognised output" }).presentation.label.completed,
    ).toBe("Collected");
  });
  it("an attach-only cell is hidden (the image row shows it); a cell that does more keeps its row; a skill the plugin does not know renders as any cell", () => {
    expect(cell('attach_image("/tmp/red.png")', { status: "ok", stdout: "Loaded 1 image" }).presentation.suppress).toBe(
      true,
    );
    expect(cell('attach_image("/tmp/red.png")\nprint(1)', { status: "ok" }).presentation.suppress).toBeUndefined();
    const other = cell('res = await some_skill("a query")\nprint(res)', { status: "ok", stdout: "answer\n" });
    expect(other.item).toMatchObject({ type: "tool", tool: "python_repl" });
    expect(other.presentation.label.completed).toBe("Ran");
  });
  it("a spawn cell is hidden (the subagent's card is the row) unless it failed; several spawns in one cell read as one header", () => {
    expect(cell("h = await rlm.spawn(p, name='worker-a')", { status: "ok" }).presentation.suppress).toBe(true);
    expect(
      cell("h = await rlm.spawn(p, name='a')", { status: "error", error: { ename: "E" } }).presentation.suppress,
    ).toBeUndefined();
    const fan = cell(
      "await rlm.spawn(p, name='a')\nawait rlm.spawn(p, name='b')\nawait rlm.spawn(p, name='c')\nawait rlm.spawn(p, name='d')",
      { status: "ok" },
    ).presentation;
    expect(fan).toMatchObject({ label: { completed: "Started 4 subagents" }, title: "\u00b7 a, b, c +1" });
    expect(fan.suppress).toBeUndefined();
  });
  it("spawn and collect cells are titled from the call", () => {
    const spawn = cell("h = await rlm.spawn(prompt, name='worker-a', cwd='.')", {
      status: "ok",
      durationMs: 40,
      result: "RLMSpawnHandle(...)",
    });
    expect(spawn.kind).toBe("spawn");
    expect(spawn.presentation).toMatchObject({ icon: { glyph: "UserRound" }, title: "worker-a" });
    expect(spawn.presentation.label).toEqual({ pending: "Spawning", completed: "Spawned" });
    expect(spawn.output).toBe("RLMSpawnHandle(...)");
    expect(cell("rows = await rlm.collect(timeout_ms=1000)", { status: "ok" }).presentation.title).toBe("agents");
  });
  it("images count below the output; background output is labelled", () => {
    const view = cellView({
      code: "display(img)",
      status: "completed",
      details: { status: "ok", durationMs: 3, backgroundOutput: "late\n" },
      imageCount: 1,
    });
    expect(view.output).toBe("1 image rendered below");
    const withStdout = cellView({
      code: "x",
      status: "completed",
      details: { stdout: "a\n", backgroundOutput: "late\n" },
    });
    expect(withStdout.output).toBe("a\n[background output (unattributed)]\nlate");
  });
  it("durations and long output", () => {
    expect(formatDuration(2)).toBe("2ms");
    expect(formatDuration(1600)).toBe("1.6s");
    const long = "x".repeat(20_000);
    const view = cell("print(x)", { status: "ok", stdout: long });
    expect(view.output.length).toBeLessThan(16_100);
    expect(view.output).toContain("characters omitted");
    expect(cell("print(x)", undefined, "running", undefined).presentation.title.length).toBeLessThanOrEqual(160);
    expect(
      cell(`print('${"lorem ipsum ".repeat(20)}')`, undefined, "running").presentation.title.length,
    ).toBeLessThanOrEqual(160);
  });
});

describe("a cell that only asks the user a question", () => {
  const form = `answers = await bb.ask_form([{"id": "db", "prompt": "Which database?", "header": "Database", "options": ["pg"]}])`;
  it("is its own kind, titled by the header, else the first prompt, else the question text", () => {
    expect(classifyCell(form)).toBe("ask");
    expect(classifyCell("a = await bb.ask_user('Which colour?', ['red'])")).toBe("ask");
    expect(askTitle(form)).toBe("Database");
    expect(askTitle(`await bb.ask_form([{"id": "x", "prompt": "Which database?"}])`)).toBe("Which database?");
    expect(askTitle("a = await bb.ask_user('Which colour?', ['red'])")).toBe("Which colour?");
    expect(classifyCell("await bb.plan(['a'])")).toBe("plan");
  });
  it("shows as 'Asking you' / 'Asked you' with what it asks, not as raw code", () => {
    const view = cellView({ code: form, status: "running" });
    expect(view.presentation).toMatchObject({
      label: { pending: "Asking you", completed: "Asked you" },
      title: "Database",
    });
  });
});

describe("a call to a skill Prime loaded", () => {
  const skills = ["codex-search", "brave-search", "attach-image", "goal"].map((name) => ({ name }));
  const view = (code: string, result?: string) =>
    cellView({ code, skills, status: "completed", details: { result }, text: result });
  it("shows the skill's name and its first argument, with the result as indented JSON", () => {
    const v = view(
      `r = await codex_search.search("What changed in Astro?", freshness="pw")\nprint(r)`,
      "{'answer': 'x', 'ok': True, 'n': None}",
    );
    expect(v.presentation.label).toEqual({ pending: "Codex Search", completed: "Codex Search" });
    expect(v.presentation.title).toBe("\u00b7 What changed in Astro?");
    expect(v.presentation.icon.glyph).toBe("Wrench");
    expect(v.item).toMatchObject({ result: JSON.stringify({ answer: "x", ok: true, n: null }, null, 2) });
  });
  it("only re-indents: numbers and strings come out exactly as they went in", () => {
    const raw = '{"a": 1.0, "big": 12345678901234567890, "e": 1e3, "s": "x, [y]: \\"z\\"", "list": [], "o": {}}';
    expect(JSON.parse(prettyResult(raw))).toEqual(JSON.parse(raw));
    expect(prettyResult(raw)).toContain('"a": 1.0,');
    expect(prettyResult(raw)).toContain('"big": 12345678901234567890,');
    expect(prettyResult(raw)).toContain('"e": 1e3,');
    expect(prettyResult(raw)).toContain('"list": [],');
    expect(prettyResult("{'n': 2.50, 'ok': True}")).toBe('{\n  "n": 2.50,\n  "ok": true\n}');
  });
  it("handles a skill that is itself the callable, and keeps a plain cell plain", () => {
    expect(view(`print(await brave_search("glm pricing", count=10))`).presentation.title).toBe("\u00b7 glm pricing");
    expect(view(`x = 1`).presentation.label.completed).toBe("Ran");
    expect(cellView({ code: `await codex_search.search("q")`, status: "running" }).presentation.label.pending).toBe(
      "Running",
    );
  });
  it("is not fooled by a skill name inside a string, and leaves image attaching to its own row", () => {
    expect(view(`print("codex_search(1)")`).presentation.label.completed).toBe("Ran");
    expect(view(`attach_image("/tmp/a.png")`).presentation.suppress).toBe(true);
  });
});

describe("a skill that declares its row kind", () => {
  const search: SkillInfo = { name: "fixture-search", row: "web-search", queryArg: "query" };
  const view = (code: string, skills: SkillInfo[], result = "answer text") =>
    cellView({ code, skills, status: "completed", details: { result }, text: result });
  it("becomes the native web search row, with the query by keyword or as the first argument", () => {
    const byKeyword = view(`r = await fixture_search.run(limit=3, query="Astro release")\nprint(r)`, [search]);
    expect(byKeyword.item).toEqual({ type: "webSearch", queries: ["Astro release"] });
    expect(byKeyword.output).toBe("answer text");
    expect(view(`await fixture_search("plain first")`, [{ name: "fixture-search", row: "web-search" }]).item).toEqual({
      type: "webSearch",
      queries: ["plain first"],
    });
  });
  it("covers fetch, read and image kinds from the argument the skill names", () => {
    expect(
      view(`await fixture_search(url="https://a.dev/x")`, [{ name: "fixture-search", row: "web-fetch", urlArg: "url" }])
        .item,
    ).toEqual({
      type: "webFetch",
      url: "https://a.dev/x",
      pattern: null,
    });
    expect(
      view(`fixture_search(path="/tmp/a.txt")`, [{ name: "fixture-search", row: "file-read", pathArg: "path" }]).item,
    ).toEqual({
      type: "fileRead",
      path: "/tmp/a.txt",
    });
    expect(view(`fixture_search("/tmp/a.png")`, [{ name: "fixture-search", row: "image-view" }]).item).toEqual({
      type: "imageView",
      path: "/tmp/a.png",
    });
  });
  it("is the generic skill row when no row kind is declared, and keeps a failed call as a failed cell", () => {
    expect(view(`await fixture_search("q")`, [{ name: "fixture-search" }]).item.type).toBe("tool");
    expect(
      cellView({ code: `await fixture_search("q")`, skills: [search], status: "failed", text: "boom" }).item.type,
    ).toBe("tool");
  });
});

describe("skill frontmatter", () => {
  const fixture = readFileSync(new URL("./fixtures/skills/fixture-search/SKILL.md", import.meta.url), "utf8");
  it("reads the row kind and argument names from the metadata map and nothing else", () => {
    expect(skillInfo("fixture-search", fixture)).toEqual({
      name: "fixture-search",
      row: "web-search",
      queryArg: "query",
    });
    expect(skillInfo("x", "---\nname: x\nbb-row: web-search\n---\n")).toEqual({ name: "x" });
    expect(skillInfo("x", "---\nmetadata:\n  bb-row: nonsense\n---\n")).toEqual({ name: "x" });
    expect(skillInfo("x", undefined)).toEqual({ name: "x" });
  });
  it("reads the file the daemon names", async () => {
    const path = fileURLToPath(new URL("./fixtures/skills/fixture-search/SKILL.md", import.meta.url));
    expect(await readSkillInfo("fixture-search", path)).toMatchObject({ row: "web-search" });
    expect(await readSkillInfo("gone", "/nonexistent/SKILL.md")).toEqual({ name: "gone" });
    expect(await readSkillInfo("dir", fileURLToPath(new URL("./fixtures", import.meta.url)))).toEqual({ name: "dir" });
    expect(await readSkillInfo("none", undefined)).toEqual({ name: "none" });
  });
});
