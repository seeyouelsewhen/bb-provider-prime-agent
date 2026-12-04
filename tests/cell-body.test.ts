import { describe, expect, it } from "vitest";
import { cellPayload, tracebackTones, visibleLines } from "../src/ui/cell-body.js";

describe("python cell body in bb's timeline", () => {
  it("reads the code and the output of a python_repl tool row, and nothing from other payloads", () => {
    expect(cellPayload({ arguments: { code: "print(1)" }, output: "1" })).toEqual({
      code: "print(1)",
      output: "1",
    });
    expect(cellPayload({ arguments: { code: "x" } })).toEqual({ code: "x", output: "" });
    expect(cellPayload({ arguments: { path: "a" }, output: "o" })).toBeNull();
    expect(cellPayload(null)).toBeNull();
  });
  it("keeps a long cell bounded until it is opened", () => {
    const code = Array.from({ length: 61 }, (_, i) => `line_${i + 1} = ${i + 1} * 2`).join("\n");
    expect(visibleLines(code, false)).toMatchObject({ total: 61 });
    expect(visibleLines(code, false).shown).toHaveLength(30);
    expect(visibleLines(code, true).shown).toHaveLength(61);
    expect(visibleLines("x = 1\n", false)).toEqual({ shown: ["x = 1"], total: 1 });
  });

  describe("traceback tones (failed cells only)", () => {
    const output = [
      "before the failure",
      "Traceback (most recent call last):",
      '  File "<cell-3>", line 3, in <module>',
      "    print(x[10])",
      '  File "/usr/lib/python3/os.py", line 9, in helper',
      "IndexError: list index out of range",
    ].join("\n");
    const tones = (summary: string) => tracebackTones(output, summary).map((l) => l.tone);
    it("dims the frame lines of the traceback and marks the exception line from the daemon's summary", () => {
      expect(tones("IndexError: list index out of range")).toEqual([
        "plain",
        "plain",
        "frame",
        "plain",
        "frame",
        "error",
      ]);
    });
    it("takes a bare exception name (the summary of a long value) as the start of the exception line", () => {
      expect(tones("IndexError")).toEqual(["plain", "plain", "frame", "plain", "frame", "error"]);
    });
    it("styles nothing without a summary, and no File line outside a traceback", () => {
      expect(tones("")).toEqual(Array(6).fill("plain"));
      expect(tracebackTones('File "a.py", line 2\nValueError: x', "ValueError: x").map((l) => l.tone)).toEqual([
        "plain",
        "error",
      ]);
    });
  });
});
