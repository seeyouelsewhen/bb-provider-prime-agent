import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { join } from "node:path";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { serveBb, type BbHandlers } from "../src/bridge/bb-socket.js";

const handlers: BbHandlers = {
  tools: [],
  call: async () => ({ content: "ok" }),
  askUser: async () => "yes",
  askForm: async () => ({}),
  plan: () => {},
  notify: () => {},
  stream: () => {},
  diff: () => {},
  skills: () => ({}),
  skillCall: () => {},
};

async function startWindowsBridge() {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    let server!: ReturnType<typeof serveBb>;
    const endpoint = await new Promise<string>((resolve) => {
      server = serveBb("unused", handlers, undefined, resolve);
    });
    const [, host, port, token] = endpoint.split(":");
    return { server, host, port: Number(port), token };
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

describe("Windows bb transport", () => {
  it("rejects oversized incomplete requests and closes live sockets on shutdown", async () => {
    const { server, host, port } = await startWindowsBridge();
    const oversized = createConnection({ host, port });
    oversized.on("error", () => {});
    const oversizedClosed = new Promise<void>((resolve) => oversized.on("close", () => resolve()));
    await new Promise<void>((resolve) => oversized.on("connect", () => resolve()));
    oversized.write("x".repeat(16 * 1024 * 1024 + 1));
    await oversizedClosed;

    const idle = createConnection({ host, port });
    idle.on("error", () => {});
    const idleClosed = new Promise<void>((resolve) => idle.on("close", () => resolve()));
    await new Promise<void>((resolve) => idle.on("connect", () => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await idleClosed;
  });

  it("accepts large authenticated requests and bounds all open sockets", async () => {
    const { server, host, port, token } = await startWindowsBridge();
    try {
      const response = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ host, port }, () => {
          socket.write(
            token + "\n" + JSON.stringify({ method: "notify", params: { text: "x".repeat(1024 * 1024) } }) + "\n",
          );
        });
        socket.setEncoding("utf8");
        socket.on("data", resolve);
        socket.on("error", reject);
      });
      expect(JSON.parse(response)).toEqual({ result: null });
      const clients = Array.from({ length: 128 }, () => createConnection({ host, port }));
      clients.forEach((client) => client.on("error", () => {}));
      await Promise.all(clients.map((client) => new Promise<void>((resolve) => client.on("connect", () => resolve()))));
      const excess = createConnection({ host, port });
      excess.on("error", () => {});
      await new Promise<void>((resolve) => excess.on("close", () => resolve()));
      clients.forEach((client) => client.destroy());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles fragmented authentication with a coalesced request and rejects oversized authenticated bodies", async () => {
    const { server, host, port, token } = await startWindowsBridge();
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ host, port }, () => {
          socket.write(token.slice(0, 20));
          setImmediate(() => socket.write(token.slice(20) + '\n{"method":"tools"}\n'));
        });
        socket.setEncoding("utf8");
        socket.on("data", resolve);
        socket.on("error", reject);
      });
      expect(JSON.parse(reply)).toEqual({ result: [] });
      const oversized = createConnection({ host, port });
      oversized.on("error", () => {});
      const closed = new Promise<void>((resolve) => oversized.on("close", () => resolve()));
      await new Promise<void>((resolve) => oversized.on("connect", () => resolve()));
      oversized.write(token + "\n" + "x".repeat(16 * 1024 * 1024 + 1));
      await closed;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("closes an authenticated socket while its dispatch is pending", async () => {
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      started = resolve;
    });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    let server!: ReturnType<typeof serveBb>;
    const endpoint = await new Promise<string>((resolve) => {
      server = serveBb(
        "unused",
        {
          ...handlers,
          askUser: () => {
            started();
            return new Promise(() => {});
          },
        },
        undefined,
        resolve,
      );
    });
    Object.defineProperty(process, "platform", platform);
    const [, host, port, token] = endpoint.split(":");
    const client = createConnection({ host, port: Number(port) }, () =>
      client.write(token + '\n{"method":"ask_user"}\n'),
    );
    client.on("error", () => {});
    const closed = new Promise<void>((resolve) => client.on("close", () => resolve()));
    await dispatched;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closed;
  });

  it("expires incomplete requests even if the client sends data", async () => {
    const { server, host, port } = await startWindowsBridge();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const accepted = new Promise<void>((resolve) => server.once("connection", () => resolve()));
      const client = createConnection({ host, port });
      client.on("error", () => {});
      const closed = new Promise<void>((resolve) => client.on("close", () => resolve()));
      await accepted;
      client.write("{");
      await vi.advanceTimersByTimeAsync(10_000);
      await closed;
    } finally {
      vi.useRealTimers();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("authenticates loopback requests and supports the Python async and sync clients", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    let server: ReturnType<typeof serveBb>;
    const endpoint = await new Promise<string>((resolve) => {
      server = serveBb("unused", handlers, undefined, resolve);
    });
    Object.defineProperty(process, "platform", platform);
    try {
      const [, host, port] = endpoint.split(":");
      const denied = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ host, port: Number(port) }, () => socket.write("0".repeat(64) + "\n"));
        socket.setEncoding("utf8");
        socket.on("data", resolve);
        socket.on("error", reject);
      });
      expect(JSON.parse(denied)).toEqual({ error: "unauthorized" });
      const dir = mkdtempSync(join(tmpdir(), "bb bridge with spaces "));
      try {
        mkdirSync(join(dir, "src"));
        cpSync(join(process.cwd(), "skill/src/bb"), join(dir, "src/bb"), { recursive: true });
        mkdirSync(join(dir, "sessions"));
        writeFileSync(
          join(dir, "sessions", "test-session.json"),
          JSON.stringify({ socket: endpoint, threadId: "thread" }),
        );
        const script = `import asyncio, sys
sys.path.insert(0, sys.argv[1])
import bb
assert asyncio.run(bb.call("test")) == "ok"
assert bb._call_sync("tools") == []
`;
        await promisify(execFile)(
          process.platform === "win32" ? "python" : "python3",
          ["-c", script, join(dir, "src")],
          {
            env: { ...process.env, RLM_SESSION_ID: "test-session", PYTHONDONTWRITEBYTECODE: "1" },
          },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });
});
