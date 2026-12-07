import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient, socketCandidates } from "../src/bridge/daemon-client.js";

const executable = process.env.PRIME_TEST_DAEMON_EXE;
describe.skipIf(!executable)("installed Prime daemon", () => {
  it("connects to an isolated daemon and lists sessions without login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime daemon spaces "));
    const endpoint = join(dir, "daemon.sock");
    vi.stubEnv("PRIME_AGENT_DAEMON_SOCKET", endpoint);
    const daemon = spawn(executable!, ["--offline", "--mode", "daemon", "--daemon-socket", endpoint], {
      cwd: dir,
      env: { ...process.env, PRIME_AGENT_CODING_AGENT_DIR: join(dir, "agent") },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    daemon.stderr.setEncoding("utf8");
    daemon.stderr.on("data", (data: string) => {
      stderr += data;
    });
    const client = new DaemonClient(socketCandidates()[0]);
    try {
      let connected = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if (daemon.exitCode !== null) throw new Error(`daemon exited: ${stderr}`);
        try {
          await client.connect();
          connected = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (!connected) throw new Error(`daemon did not start: ${stderr}`);
      expect(await client.request({ type: "list" })).toMatchObject({ sessions: expect.any(Array) });
    } finally {
      client.close();
      if (daemon.exitCode === null) {
        daemon.kill();
        await new Promise<void>((resolve) => daemon.once("exit", () => resolve()));
      }
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
