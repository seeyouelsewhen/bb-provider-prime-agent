// Client for the prime-agent daemon Unix socket (protocol 7, newline-delimited JSON).
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join, win32 } from "node:path";

export class DaemonError extends Error {
  constructor(
    readonly code: string,
    detail?: string,
    readonly errorInfo?: unknown,
  ) {
    super(detail ? `prime daemon: ${code}: ${detail}` : `prime daemon: ${code}`);
  }
}
/** The commands without which the plugin cannot drive a session at all. Every other command is optional: a daemon that does not know it loses that feature only. */
export const CORE_COMMANDS = [
  "list",
  "create",
  "attach",
  "detach",
  "prompt",
  "abort",
  "get_state",
  "get_available_models",
] as const;
/** The other commands the bridge sends: each one feeds one feature (heartbeats, subagents, shells, stats, queue, models, ...) that goes away alone when the daemon does not know it. */
export const OPTIONAL_COMMANDS = [
  "abort_compaction",
  "append_custom_message",
  "cancel_rlm_child",
  "compact",
  "cron_list",
  "delete_rlm_subagent",
  "delete_saved_session",
  "execute_bash",
  "export_jsonl",
  "fork",
  "get_commands",
  "get_connection_state",
  "get_context_tree",
  "get_mcp_connections",
  "get_model_catalog",
  "get_rlm_children",
  "get_session_messages",
  "get_session_stats",
  "get_system_prompt",
  "heartbeat_manage",
  "heartbeats_list",
  "kill",
  "kill_kernel_bash",
  "list_kernel_bash",
  "rename",
  "rename_saved_session",
  "resume_queue",
  "roster_subscribe",
  "send_message",
  "set_auto_compaction",
  "set_auto_retry",
  "set_model",
  "set_service_tier",
  "set_thinking_level",
  "steer",
  "switch_session",
  "wait_for_idle",
] as const;
const TESTED_VERSION = "0.10.7";
const UNKNOWN_COMMAND = /^Unknown (?:daemon )?command: (\S+)/i;

/** bb forwards bridge stderr to the host-daemon log and keeps a tail for exit diagnostics. */
export function log(message: string): void {
  process.stderr.write(`prime-bridge: ${message}\n`);
}
export interface SessionEvent {
  activeSessionId: string;
  event: Record<string, unknown> & { type: string };
  meta: { sequence: number; cursor: { generation: string; sequence: number } };
}
export type Frame = Record<string, unknown> & { type: string };
const REQUEST_TIMEOUT_MS = 60_000;
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000, 10_000];
interface Pending {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function windowsPipeName(path: string): string {
  if (/^\\\\[^\\/]+[\\/]pipe[\\/]/i.test(path)) return path;
  // Match pa-types' pipe_name: preserve the spelling of a relative path after
  // prefixing the current directory, then hash its ASCII-lowercased UTF-8 bytes.
  const absolute =
    /^[A-Za-z]:/.test(path) || /^[\\/]{2}/.test(path)
      ? path
      : /^[\\/]/.test(path)
        ? `${win32.parse(process.cwd()).root.slice(0, -1)}${path}`
        : `${process.cwd()}\\${path}`;
  const normalized = absolute.replace(/[A-Z]/g, (c) => c.toLowerCase());
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(normalized, "utf8")) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return `\\\\.\\pipe\\prime-agent-explicit-${hash.toString(16).padStart(16, "0")}`;
}

/** An explicit endpoint is the only candidate; otherwise use Prime's platform defaults. */
export function socketCandidates(): string[] {
  const env = process.env.PRIME_AGENT_DAEMON_SOCKET;
  if (process.platform === "win32") return [env ? windowsPipeName(env) : "\\\\.\\pipe\\prime-agent-daemon"];
  if (env) return [env];
  const uid = userInfo().uid;
  return [
    join(tmpdir(), `prime-agent-rust-${uid}`, "daemon.sock"),
    join(tmpdir(), `prime-agent-${uid}`, "daemon.sock"),
    `/tmp/prime-agent-${uid}/daemon.sock`,
  ];
}
function defaultSocketPath(): string {
  const candidates = socketCandidates();
  if (process.platform === "win32") return candidates[0]!;
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

/** One connection at a time. After the daemon drops the socket, requests wait for the next connection (hello re-run, listeners kept) and onReconnect fires. */
export class DaemonClient {
  private socket?: Socket;
  private clientId = "";
  appVersion: string | null = null;
  /** Commands this daemon answered with "Unknown command": the features that need them are off. */
  readonly unsupported = new Set<string>();
  /** The core commands this daemon does not know; the plugin cannot work with any. */
  missingCore(): string[] {
    return CORE_COMMANDS.filter((c) => this.unsupported.has(c));
  }
  /** daemon_hello.schemaRevision (pa-types DAEMON_SCHEMA_REVISION): the shape of commands and events this daemon speaks. */
  schemaRevision: number | null = null;
  serverCapabilities = new Set<string>();
  private sequence = 0;
  private pending = new Map<string, Pending>();
  private listeners = new Set<(event: SessionEvent) => void>();
  private frameListeners = new Set<(frame: Frame) => void>();
  private closeListeners = new Set<(error: Error) => void>();
  private reconnectListeners = new Set<() => void>();
  private closed?: Error;
  private ready?: Promise<void>;

  constructor(private readonly path?: string) {}

  connect(): Promise<void> {
    return this.connected();
  }

  /** The current connection; a first connect that failed (daemon not running yet) is tried again by the next caller, one attempt each. */
  private async connected(): Promise<void> {
    const ready = (this.ready ??= this.open());
    try {
      await ready;
    } catch {
      if (this.closed) throw this.closed;
      if (this.ready === ready) this.ready = this.open();
      await this.ready;
    }
  }

  private open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection(this.path ?? defaultSocketPath());
      this.socket = socket;
      let greeted = false,
        buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let frame: Frame;
          try {
            frame = JSON.parse(line) as Frame;
          } catch {
            this.lost(socket, new DaemonError("invalid_frame", line.slice(0, 200)));
            return;
          }
          if (!greeted) {
            greeted = true;
            const protocol = frame.protocol as { name?: string; version?: number } | undefined;
            if (
              frame.type !== "daemon_hello" ||
              protocol?.name !== "prime-agent.daemon" ||
              protocol.version !== 7 ||
              typeof frame.clientId !== "string"
            ) {
              reject(new DaemonError("unsupported_hello"));
              socket.destroy();
              return;
            }
            this.clientId = frame.clientId;
            this.unsupported.delete("get_model_catalog");
            this.appVersion = typeof frame.appVersion === "string" ? frame.appVersion : null;
            this.schemaRevision = typeof frame.schemaRevision === "number" ? frame.schemaRevision : null;
            this.serverCapabilities = new Set(
              Array.isArray(frame.serverCapabilities)
                ? frame.serverCapabilities.filter((v): v is string => typeof v === "string")
                : [],
            );
            resolve();
            continue;
          }
          this.dispatch(frame);
        }
      });
      socket.on("error", (error) => {
        log(`socket error: ${error.message}`);
        reject(error);
        if (greeted) this.lost(socket, new DaemonError("transport", error.message));
      });
      socket.on("close", () => {
        if (greeted) this.lost(socket, new DaemonError("closed"));
      });
    });
  }

  private dispatch(frame: Frame): void {
    if (frame.type === "response") {
      const pending = this.pending.get(String(frame.id));
      if (!pending) return;
      this.pending.delete(String(frame.id));
      if (frame.success === true) {
        pending.resolve(frame.data);
        return;
      }
      const detail = typeof frame.error === "string" ? frame.error : JSON.stringify(frame.error);
      const unknown = UNKNOWN_COMMAND.exec(detail)?.[1];
      if (unknown) {
        if (!this.unsupported.has(unknown)) log(`this prime-agent does not know the command ${unknown}`);
        this.unsupported.add(unknown);
        pending.reject(
          (CORE_COMMANDS as readonly string[]).includes(unknown)
            ? new DaemonError(
                "missing_core_command",
                `prime-agent ${this.appVersion ?? "(unknown version)"} does not know the \`${unknown}\` command, which this plugin needs; use prime-agent ${TESTED_VERSION} or a version this plugin has been updated for`,
              )
            : new DaemonError("unsupported_command", unknown),
        );
        return;
      }
      log(
        `${String(frame.command)} rejected: ${detail}${frame.errorInfo ? " " + JSON.stringify(frame.errorInfo) : ""}`,
      );
      pending.reject(new DaemonError("rejected", detail, frame.errorInfo));
      return;
    }
    if (frame.type === "session_event")
      for (const listener of this.listeners) listener(frame as unknown as SessionEvent);
    else for (const listener of this.frameListeners) listener(frame);
  }

  /** The current socket is gone: fail its requests, tell onClose, then reconnect unless close() ended the client. */
  private lost(socket: Socket, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    socket.destroy();
    if (this.pending.size) log(`${error.message}; ${this.pending.size} request(s) dropped`);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const listener of this.closeListeners) listener(error);
    if (!this.closed) this.ready = this.reconnect();
  }

  private async reconnect(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      await sleep(RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]!);
      if (this.closed) return;
      try {
        await this.open();
        break;
      } catch (error) {
        log(`reconnect attempt ${attempt + 1} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    log("reconnected to the daemon");
    for (const listener of this.reconnectListeners) listener();
  }

  /** The hello of the current (or next) connection; rejects with the connection failure when there is none. */
  async hello(): Promise<{ appVersion: string | null; schemaRevision: number | null }> {
    if (this.closed) throw this.closed;
    await this.connected();
    return { appVersion: this.appVersion, schemaRevision: this.schemaRevision };
  }
  onClose(listener: (error: Error) => void): void {
    this.closeListeners.add(listener);
  }
  onReconnect(listener: () => void): void {
    this.reconnectListeners.add(listener);
  }

  /** `timeoutMs: null` waits for the daemon's answer however long it takes (a compaction answers when it ends). */
  async request(
    command: Record<string, unknown>,
    { timeoutMs = REQUEST_TIMEOUT_MS }: { timeoutMs?: number | null } = {},
  ): Promise<unknown> {
    if (this.closed) throw this.closed;
    await this.connected();
    if (this.closed) throw this.closed;
    const id = String(++this.sequence);
    const envelope = {
      type: "command",
      id,
      clientId: this.clientId,
      protocol: { name: "prime-agent.daemon", version: 7 },
      command,
    };
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              if (this.pending.delete(id)) reject(new DaemonError("timeout", String(command.type)));
            }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.socket!.write(JSON.stringify(envelope) + "\n", (error) => {
        if (error) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

  private readonly holds = new Map<string, number>();
  /** A session's attach is shared by everyone who shows it (a delegation card and a child thread, say): the daemon detaches when the last one lets go. */
  hold(activeSessionId: string): void {
    this.holds.set(activeSessionId, (this.holds.get(activeSessionId) ?? 0) + 1);
  }
  async drop(activeSessionId: string): Promise<void> {
    const left = (this.holds.get(activeSessionId) ?? 1) - 1;
    if (left > 0) {
      this.holds.set(activeSessionId, left);
      return;
    }
    this.holds.delete(activeSessionId);
    await this.request({ type: "detach", activeSessionId }).catch(() => {});
  }

  onSessionEvent(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  /** Frames that are neither responses nor session_event: session_closed, session_binding, heartbeats_changed, daemon_closing, ... */
  onFrame(listener: (frame: Frame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  /** Resolves with the next frame (not a response) that `match` accepts, or `undefined` after `timeoutMs`: a retry that waits for the daemon to say something changed, with a bound. */
  nextFrame(match: (frame: Frame) => boolean, timeoutMs: number): Promise<Frame | undefined> {
    return new Promise((resolve) => {
      const done = (frame?: Frame) => {
        clearTimeout(timer);
        off();
        resolve(frame);
      };
      const off = this.onFrame((frame) => match(frame) && done(frame));
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = new DaemonError("closed");
    const socket = this.socket;
    if (socket) this.lost(socket, this.closed);
    else for (const listener of this.closeListeners) listener(this.closed);
  }
}
