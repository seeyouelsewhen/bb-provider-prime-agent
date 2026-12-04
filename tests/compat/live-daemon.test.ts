// Runs against a REAL prime-agent daemon (PRIME_COMPAT=1, PRIME_AGENT_DAEMON_SOCKET): `npm run compat`, used by the compatibility workflow.
// It needs no model and no login: every probe either reads or names a session that does not exist.
import { afterAll, describe, expect, it } from "vitest";
import { CORE_COMMANDS, DaemonClient, OPTIONAL_COMMANDS } from "../../src/bridge/daemon-client.js";
import { SUPPORTED_DAEMON } from "../../src/bridge/bridge.js";
import { modelList, sessionList } from "../../src/daemon-schemas.js";

const live = process.env.PRIME_COMPAT === "1";
const daemon = live ? new DaemonClient() : (undefined as never);
afterAll(() => daemon?.close());

/** A command the daemon knows answers something other than "Unknown daemon command", also for a session that does not exist. */
const known = async (type: string) => {
  try {
    await daemon.request({ type, activeSessionId: "compat-nonexistent" });
  } catch (e) {
    return !(e instanceof Error && /unsupported_command|missing_core_command/.test(e.message));
  }
  return true;
};

describe.skipIf(!live)("the plugin against a real prime-agent daemon", () => {
  it("greets with a protocol and schema revision the plugin accepts", async () => {
    const hello = await daemon.hello();
    console.log(`prime-agent ${hello.appVersion}, schema revision ${hello.schemaRevision}`);
    expect(hello.schemaRevision).toBeGreaterThanOrEqual(SUPPORTED_DAEMON.minRevision);
  });

  it("lists sessions in the shape the plugin parses", async () => {
    const reply = await daemon.request({ type: "list", all: true });
    expect(() => sessionList.parse(reply)).not.toThrow();
  });

  it("knows every core command (list and create are exercised below)", async () => {
    const missing: string[] = [];
    for (const type of CORE_COMMANDS.filter((c) => c !== "list" && c !== "create"))
      if (!(await known(type))) missing.push(type);
    expect(missing).toEqual([]);
  });

  it("reports which optional commands it knows (a missing one is a feature gone, not a failure)", async () => {
    const missing: string[] = [];
    for (const type of OPTIONAL_COMMANDS) if (!(await known(type))) missing.push(type);
    console.log(`optional commands missing: ${missing.join(", ") || "none"}`);
    expect(missing.length).toBeLessThan(OPTIONAL_COMMANDS.length);
  });

  it("opens a session without a transcript and answers state and the model catalog", async () => {
    const created = (await daemon.request({ type: "create", config: { cwd: process.cwd() }, noSession: true })) as {
      activeSessionId: string;
    };
    try {
      const state = (await daemon.request({ type: "get_state", activeSessionId: created.activeSessionId })) as Record<
        string,
        unknown
      >;
      expect(state).toHaveProperty("sessionId");
      const models = await daemon.request({ type: "get_available_models", activeSessionId: created.activeSessionId });
      expect(() => modelList.parse(models)).not.toThrow();
    } finally {
      await daemon.request({ type: "kill", activeSessionId: created.activeSessionId }).catch(() => undefined);
    }
  });
});
