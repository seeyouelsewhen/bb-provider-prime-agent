import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient, socketCandidates } from "../src/bridge/daemon-client.js";

describe.skipIf(process.platform !== "win32")("native Windows daemon pipe", () => {
  it("connects to the pipe derived from an explicit path containing spaces and exchanges a command", async () => {
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", `C:\\Prime Agent Test\\${randomUUID()}\\daemon.sock`);
    const pipe = socketCandidates()[0]!;
    expect(pipe).toMatch(/^\\\\\.\\pipe\\prime-agent-explicit-[0-9a-f]{16}$/);
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.write(
        JSON.stringify({
          type: "daemon_hello",
          protocol: { name: "prime-agent.daemon", version: 7 },
          clientId: "native-test",
        }) + "\n",
      );
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        socket.write(
          JSON.stringify({
            type: "response",
            id: request.id,
            command: request.command.type,
            success: true,
            data: request.command,
          }) + "\n",
        );
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(pipe, resolve));
    const client = new DaemonClient(pipe);
    try {
      expect(await client.request({ type: "echo", text: "path with spaces" })).toEqual({
        type: "echo",
        text: "path with spaces",
      });
    } finally {
      client.close();
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
    }
  });
});
