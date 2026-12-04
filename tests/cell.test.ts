// The cell card port, checked against the cases of prime's pa-tui tool_card/ipython/tests.rs and the TypeScript preview golden corpus.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  cellView,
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
    expect(view.presentation).toEqual({
      label: { pending: "Messaging", completed: "Messaged" },
      icon: { glyph: "Sent" },
      title: "Worker · delivered",
    });
    expect(view.output).toBe("");
    const queued = cell("send()", {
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
    expect(queued.presentation.title).toBe("send() · ↑ 1 lines");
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
