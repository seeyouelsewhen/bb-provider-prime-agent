// One mapping from the bridge's failures to bb's recovery hints (R1: sessionArchived | authRequired | restartRecommended | staleTurn | rateLimited).
import {
  BRIDGE_JSON_RPC_ERRORS,
  experimental_BridgeRecoveryError as BridgeRecoveryError,
} from "@get-bb/plugin-sdk/provider-bridge";
import { DaemonError } from "./daemon-client.js";

type Kind = "staleTurn" | "sessionArchived" | "authRequired" | "rateLimited" | "restartRecommended";
interface Recovery {
  code: number;
  kind: Kind;
  retryable: boolean;
}
const { BRIDGE_ERROR, NO_ACTIVE_TURN, SESSION_NOT_RESTORABLE } = BRIDGE_JSON_RPC_ERRORS;

/** DaemonError codes raised by the bridge itself or by its connection. */
const BRIDGE_CODES: Record<string, Recovery> = {
  stale_turn: { code: NO_ACTIVE_TURN, kind: "staleTurn", retryable: false },
  session_file_missing: { code: SESSION_NOT_RESTORABLE, kind: "sessionArchived", retryable: false },
  closed: { code: BRIDGE_ERROR, kind: "restartRecommended", retryable: true },
  transport: { code: BRIDGE_ERROR, kind: "restartRecommended", retryable: true },
};
/** The daemon's typed refusals (pa-types daemon/outbound.rs DaemonErrorInfo, `rejected` with errorInfo.code); the transient ones ask bb for its retry ladder. */
const DAEMON_CODES: Record<string, Recovery> = {
  model_provider_unauthenticated: { code: BRIDGE_ERROR, kind: "authRequired", retryable: false },
  missing_session_cwd: { code: SESSION_NOT_RESTORABLE, kind: "sessionArchived", retryable: false },
  command_result_uncertain: { code: BRIDGE_ERROR, kind: "restartRecommended", retryable: false },
  session_import_file_not_found: { code: SESSION_NOT_RESTORABLE, kind: "sessionArchived", retryable: false },
  session_recovering: { code: BRIDGE_ERROR, kind: "rateLimited", retryable: true },
  update_restarting: { code: BRIDGE_ERROR, kind: "rateLimited", retryable: true },
  worker_overloaded: { code: BRIDGE_ERROR, kind: "rateLimited", retryable: true },
};

function recoveryFor(error: DaemonError): Recovery | undefined {
  if (error.code !== "rejected") return BRIDGE_CODES[error.code];
  const info = error.errorInfo as { code?: unknown } | undefined;
  return typeof info?.code === "string" ? DAEMON_CODES[info.code] : undefined;
}

/** The live worker that already holds a session another client opened (daemon `session_already_active`), if this is that refusal. */
export function heldBy(error: unknown): string | undefined {
  if (!(error instanceof DaemonError) || error.code !== "rejected") return undefined;
  const info = error.errorInfo as { code?: unknown; activeSessionId?: unknown } | undefined;
  return info?.code === "session_already_active" && typeof info.activeSessionId === "string"
    ? info.activeSessionId
    : undefined;
}

/** What a failed bridge request answers with: a recovery hint when bb can act on it, otherwise the error as is. */
export function bridgeError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  const recovery = error instanceof DaemonError ? recoveryFor(error) : undefined;
  if (!recovery) return error;
  return new BridgeRecoveryError({
    code: recovery.code,
    message: error.message,
    recovery: { kind: recovery.kind, message: error.message, retryable: recovery.retryable },
    cause: error,
  });
}
