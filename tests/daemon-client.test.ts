import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, DaemonError } from "../src/bridge/daemon-client.js";

interface Command {
  id: string;
  clientId: string;
  command: { type: string; [key: string]: unknown };
}
interface Fake {
  server: Server;
  path: string;
  sockets: Socket[];
  commands: Command[];
  send(socket: Socket, frame: unknown): void;
  close(): void;
}

const HELLO = {
  type: "daemon_hello",
  protocol: { name: "prime-agent.daemon", version: 7 },
  clientId: "daemon-client:test",
};

function fakeDaemon(hello: unknown = HELLO, at?: string): Promise<Fake> {
  const dir = at ? dirname(at) : mkdtempSync(join(tmpdir(), "prime-fake-daemon-"));
  const path = at ?? join(dir, "daemon.sock");
  const fake: Fake = {
    server: createServer(),
    path,
    sockets: [],
    commands: [],
    send: (socket, frame) => {
      socket.write(JSON.stringify(frame) + "\n");
    },
    close: () => {
      for (const s of fake.sockets) s.destroy();
      fake.server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  fake.server.on("connection", (socket) => {
    fake.sockets.push(socket);
    socket.setEncoding("utf8");
    fake.send(socket, hello);
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const envelope = JSON.parse(buffer.slice(0, newline)) as Command & { type: string; protocol: unknown };
        buffer = buffer.slice(newline + 1);
        expect(envelope).toMatchObject({
          type: "command",
          clientId: "daemon-client:test",
          protocol: { name: "prime-agent.daemon", version: 7 },
        });
        fake.commands.push(envelope);
        const { id, command } = envelope;
        if (command.type === "echo")
          fake.send(socket, { id, type: "response", command: "echo", success: true, data: command });
        if (command.type === "reject")
          fake.send(socket, {
            id,
            type: "response",
            command: "reject",
            success: false,
            error: "Unknown active session: x",
            errorInfo: { code: "session_recovering", activeSessionId: "x" },
          });
        if (command.type === "drop") socket.destroy();
      }
    });
  });
  return new Promise((resolve) => fake.server.listen(path, () => resolve(fake)));
}

let fake: Fake;
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  fake = await fakeDaemon();
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  fake.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const logged = () => stderr.mock.calls.map((call) => String(call[0]));

describe("DaemonClient", () => {
  it("completes the hello handshake and echoes the daemon's clientId on every command", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    expect(await client.request({ type: "echo", n: 1 })).toEqual({ type: "echo", n: 1 });
    expect(fake.commands[0]!.clientId).toBe("daemon-client:test");
    client.close();
  });
  it("a first connect that failed (daemon not running) is tried again by the next call, once the daemon is up", async () => {
    const late = join(dirname(fake.path), "late.sock");
    const client = new DaemonClient(late);
    await expect(client.connect().catch((e: Error & { code?: string }) => e.code ?? e.message)).resolves.toBe("ENOENT");
    await expect(client.hello()).rejects.toMatchObject({ code: "ENOENT" });
    const started = await fakeDaemon(HELLO, late);
    expect(await client.request({ type: "echo", n: 7 })).toEqual({ type: "echo", n: 7 });
    client.close();
    started.server.close();
  });
  it("a command the daemon answers late (compact) can wait without a timeout; every other command times out at 60 s", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ordinary = client.request({ type: "silent" }).catch((e: DaemonError) => e.code);
    const patient = client.request({ type: "silent" }, { timeoutMs: null });
    let settled = false;
    void patient.then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(ordinary).resolves.toBe("timeout");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(settled).toBe(false);
    client.close();
  });
  it("rejects connect on a hello with the wrong protocol version", async () => {
    fake.close();
    fake = await fakeDaemon({ ...HELLO, protocol: { name: "prime-agent.daemon", version: 6 } });
    const client = new DaemonClient(fake.path);
    await expect(client.connect()).rejects.toMatchObject({ code: "unsupported_hello" });
  });
  it("correlates responses by id regardless of arrival order", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const [a, b] = await Promise.all([
      client.request({ type: "echo", n: "a" }),
      client.request({ type: "echo", n: "b" }),
    ]);
    expect(a).toEqual({ type: "echo", n: "a" });
    expect(b).toEqual({ type: "echo", n: "b" });
    expect(fake.commands.map((c) => c.id)).toEqual(["1", "2"]);
    client.close();
  });
  it("turns a daemon rejection into a DaemonError with errorInfo and logs it to stderr", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const error = await client.request({ type: "reject" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect(error).toMatchObject({
      code: "rejected",
      message: "prime daemon: rejected: Unknown active session: x",
      errorInfo: { code: "session_recovering", activeSessionId: "x" },
    });
    expect(logged()).toEqual([
      'prime-bridge: reject rejected: Unknown active session: x {"code":"session_recovering","activeSessionId":"x"}\n',
    ]);
    client.close();
  });
  it("times out a request the daemon never answers", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    vi.useFakeTimers();
    const rejected = expect(client.request({ type: "hang" })).rejects.toMatchObject({
      code: "timeout",
      message: "prime daemon: timeout: hang",
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    client.close();
  });
  it("delivers session_event frames to subscribers until they unsubscribe", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const seen: unknown[] = [];
    const unsubscribe = client.onSessionEvent((event) => seen.push(event));
    const frame = {
      type: "session_event",
      activeSessionId: "s1",
      event: { type: "agent_start" },
      meta: { sequence: 1, cursor: { generation: "g", sequence: 1 } },
    };
    fake.send(fake.sockets[0]!, frame);
    await client.request({ type: "echo" });
    expect(seen).toEqual([frame]);
    unsubscribe();
    fake.send(fake.sockets[0]!, frame);
    await client.request({ type: "echo" });
    expect(seen).toHaveLength(1);
    client.close();
  });
  it("fails pending requests, notifies onClose, then reconnects with a fresh hello and keeps subscribers", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const closes: Error[] = [],
      reconnects: number[] = [],
      seen: unknown[] = [];
    client.onClose((error) => closes.push(error));
    client.onReconnect(() => reconnects.push(fake.sockets.length));
    client.onSessionEvent((event) => seen.push(event));
    const dropped = client.request({ type: "drop" });
    await expect(dropped).rejects.toMatchObject({ code: "closed" });
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ code: "closed" });
    expect(logged()).toEqual(["prime-bridge: prime daemon: closed; 1 request(s) dropped\n"]);
    expect(await client.request({ type: "echo", after: "reconnect" })).toEqual({ type: "echo", after: "reconnect" });
    expect(reconnects).toEqual([2]);
    expect(fake.commands.at(-1)!.clientId).toBe("daemon-client:test");
    const frame = {
      type: "session_event",
      activeSessionId: "s1",
      event: { type: "agent_start" },
      meta: { sequence: 1, cursor: { generation: "g", sequence: 1 } },
    };
    fake.send(fake.sockets[1]!, frame);
    await client.request({ type: "echo" });
    expect(seen).toEqual([frame]);
    client.close();
    expect(closes).toHaveLength(2);
  });
  it("retries with backoff while the daemon stays down and does not reconnect after close()", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const path = fake.path;
    fake.server.close();
    fake.sockets[0]!.destroy();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(logged().some((line) => line.startsWith("prime-bridge: reconnect attempt 1 failed"))).toBe(true);
    fake.server = createServer((socket) => {
      fake.sockets.push(socket);
      fake.send(socket, HELLO);
    });
    await new Promise<void>((resolve) => fake.server.listen(path, resolve));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(fake.sockets).toHaveLength(2);
    client.close();
    fake.sockets[1]!.destroy();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(fake.sockets).toHaveLength(2);
    await expect(client.request({ type: "echo" })).rejects.toMatchObject({ code: "closed" });
  });
  it("delivers session_closed and session_binding frames to onFrame subscribers", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const frames: unknown[] = [];
    client.onFrame((frame) => frames.push(frame));
    const closed = {
      type: "session_closed",
      activeSessionId: "747386eeaeac",
      reason: "killed",
      meta: { sequence: 1, cursor: { generation: "a765ac499f9c", sequence: 1 } },
    };
    const binding = {
      type: "session_binding",
      previousActiveSessionId: "747386eeaeac",
      activeSessionId: "a0e55281339c",
      sessionId: "01a23a52-7e7c-74e9-80db-51fe55caedaf",
      sessionFile: "/tmp/01a23a52.jsonl",
    };
    fake.send(fake.sockets[0]!, closed);
    fake.send(fake.sockets[0]!, {
      type: "session_event",
      activeSessionId: "x",
      event: { type: "agent_start" },
      meta: { sequence: 1, cursor: { generation: "g", sequence: 1 } },
    });
    fake.send(fake.sockets[0]!, binding);
    await client.request({ type: "echo" });
    expect(frames).toEqual([closed, binding]);
    client.close();
  });
  it("close() notifies onClose and rejects later requests", async () => {
    const client = new DaemonClient(fake.path);
    await client.connect();
    const closes: Error[] = [];
    client.onClose((error) => closes.push(error));
    client.close();
    expect(closes).toHaveLength(1);
    await expect(client.request({ type: "echo" })).rejects.toMatchObject({ code: "closed" });
    expect(logged()).toEqual([]);
  });
});

describe("socket discovery", () => {
  it("uses the Prime Windows pipe and maps explicit socket paths like pa-types", async () => {
    const { socketCandidates } = await import("../src/bridge/daemon-client.js");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", "");
      expect(socketCandidates()).toEqual(["\\\\.\\pipe\\prime-agent-daemon"]);
      vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", "\\\\server\\PIPE\\mine");
      expect(socketCandidates()).toEqual(["\\\\server\\PIPE\\mine"]);
      vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", "C:\\Temp\\daemon.sock");
      expect(socketCandidates()).toEqual(["\\\\.\\pipe\\prime-agent-explicit-23c4a64f9f5f3040"]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
    }
  });
  it.skipIf(process.platform === "win32")(
    "an explicit PRIME_AGENT_DAEMON_SOCKET is the only candidate (no fallback to another daemon); without it the usual dirs are tried",
    async () => {
      const { socketCandidates } = await import("../src/bridge/daemon-client.js");
      vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", "/tmp/mine.sock");
      expect(socketCandidates()).toEqual(["/tmp/mine.sock"]);
      vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", "");
      expect(socketCandidates().length).toBeGreaterThan(1);
      expect(socketCandidates()).not.toContain("");
      vi.unstubAllEnvs();
    },
  );
});
