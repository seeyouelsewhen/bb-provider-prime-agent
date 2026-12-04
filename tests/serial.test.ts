import { describe, expect, it } from "vitest";
import { serialPerKey } from "../src/serial.js";

describe("serialPerKey (one child thread per delegation, however the event callbacks overlap)", () => {
  it("runs tasks of one key in turn, tasks of other keys beside them, and survives a failing task", async () => {
    const serial = serialPerKey();
    const log: string[] = [];
    const task =
      (name: string, ms: number, fail = false) =>
      async () => {
        log.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      };
    const a1 = serial("thr_a", task("a1", 20, true));
    const a2 = serial("thr_a", task("a2", 1));
    const b1 = serial("thr_b", task("b1", 1));
    await expect(a1).rejects.toThrow("a1");
    expect(await a2).toBe("a2");
    expect(await b1).toBe("b1");
    expect(log.indexOf("start a2")).toBeGreaterThan(log.indexOf("end a1"));
    expect(log.indexOf("start b1")).toBeLessThan(log.indexOf("end a1"));
  });
});
