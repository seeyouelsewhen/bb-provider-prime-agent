import { describe, expect, it } from "vitest";
import { userBashCommand } from "../src/user-bash.js";

const text = (t: string) => [{ type: "text" as const, text: t, mentions: [] }];

describe("userBashCommand", () => {
  it("reads !cmd and !!cmd", () => {
    expect(userBashCommand(text("!ls -la"))).toEqual({ command: "ls -la", excludeFromContext: false });
    expect(userBashCommand(text("  !!git status "))).toEqual({ command: "git status", excludeFromContext: true });
  });
  it("leaves ordinary messages, a bare ! and mixed input to the model", () => {
    expect(userBashCommand(text("hello !ls"))).toBeUndefined();
    expect(userBashCommand(text("!"))).toBeUndefined();
    expect(userBashCommand(text("!!  "))).toBeUndefined();
    expect(userBashCommand([...text("!ls"), ...text("more")])).toBeUndefined();
  });
});
