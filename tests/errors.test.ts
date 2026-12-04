import { describe, expect, it } from "vitest";
import { experimental_BridgeRecoveryError as BridgeRecoveryError } from "@get-bb/plugin-sdk/provider-bridge";
import { DaemonError } from "../src/bridge/daemon-client.js";
import { bridgeError, heldBy } from "../src/bridge/errors.js";

describe("bridgeError", () => {
  it("maps the daemon's typed refusals and the bridge's own codes to recovery hints", () => {
    const auth = bridgeError(
      new DaemonError("rejected", "no credential", { code: "model_provider_unauthenticated", provider: "openai" }),
    ) as BridgeRecoveryError;
    expect(auth).toBeInstanceOf(BridgeRecoveryError);
    expect(auth.recovery).toMatchObject({ kind: "authRequired", retryable: false });
    expect(auth.message).toBe("prime daemon: rejected: no credential");
    expect(
      (bridgeError(new DaemonError("rejected", "busy", { code: "worker_overloaded" })) as BridgeRecoveryError).recovery
        .kind,
    ).toBe("rateLimited");
    expect((bridgeError(new DaemonError("stale_turn")) as BridgeRecoveryError).code).toBe(-32001);
    expect(
      (bridgeError(new DaemonError("session_file_missing", "/x.jsonl")) as BridgeRecoveryError).recovery.kind,
    ).toBe("sessionArchived");
  });
  it("maps missing_session_cwd to a session that cannot be restored and command_result_uncertain to a non-retryable restart hint", () => {
    expect(
      (bridgeError(new DaemonError("rejected", "cwd gone", { code: "missing_session_cwd" })) as BridgeRecoveryError)
        .recovery,
    ).toMatchObject({ kind: "sessionArchived", retryable: false });
    expect(
      (bridgeError(new DaemonError("rejected", "unsure", { code: "command_result_uncertain" })) as BridgeRecoveryError)
        .recovery,
    ).toMatchObject({ kind: "restartRecommended", retryable: false });
  });
  it("names the live worker that holds a session another client opened", () => {
    const held = new DaemonError("rejected", "held", { code: "session_already_active", activeSessionId: "live-9" });
    expect(heldBy(held)).toBe("live-9");
    expect(heldBy(new DaemonError("rejected", "x", { code: "worker_overloaded" }))).toBeUndefined();
  });
  it("passes other errors through unchanged", () => {
    const plain = new DaemonError("rejected", "Unknown daemon command: x");
    expect(bridgeError(plain)).toBe(plain);
    const unknownInfo = new DaemonError("rejected", "x", { code: "something_new" });
    expect(bridgeError(unknownInfo)).toBe(unknownInfo);
    expect(bridgeError("boom")).toBeInstanceOf(Error);
  });
});
