import { describe, expect, it } from "vitest";
import { primeAppContract, primePanelContract, SESSION_CALLS } from "../src/panel-contract.js";

const samples: Record<string, object> = {
  snapshot: {},
  goal: {},
  sessionStats: {},
  systemPrompt: {},
  mcpConnections: {},
  goalControl: { action: "pause" },
  harnessRollback: { refinementId: "refine_1" },
  heartbeatManage: { jobId: "j", action: "pause" },
  renameSession: { title: "t" },
  cancelSubagent: {},
};
const accepts = async (schema: { "~standard": { validate(v: unknown): unknown } }, value: unknown) => {
  const result = (await schema["~standard"].validate(value)) as { issues?: unknown };
  return result.issues === undefined;
};

describe("session-scoped calls", () => {
  it("are defined once: the host takes a session id, the app a thread id, with the same other fields", async () => {
    expect([...SESSION_CALLS].sort()).toEqual(Object.keys(samples).sort());
    for (const method of SESSION_CALLS) {
      const host = primePanelContract[method].input;
      const app = primeAppContract[method].input;
      expect(await accepts(host, { sessionId: "s", ...samples[method] }), `host ${method}`).toBe(true);
      expect(await accepts(host, { threadId: "t", ...samples[method] }), `host ${method} by thread`).toBe(false);
      expect(await accepts(app, { threadId: "t", ...samples[method] }), `app ${method}`).toBe(true);
      expect(await accepts(app, { sessionId: "s", ...samples[method] }), `app ${method} by session`).toBe(false);
    }
  });
  it("keep the parameters of each call (a rollback needs its refinement id)", async () => {
    expect(await accepts(primeAppContract.harnessRollback.input, { threadId: "t" })).toBe(false);
    expect(await accepts(primeAppContract.heartbeatManage.input, { threadId: "t", jobId: "j", action: "stop" })).toBe(
      false,
    );
  });
});
