import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// bb-app's own smoke-boot.mjs uses the same isolated launcher and Windows cleanup.
const run = promisify(execFile);
const bbPackage = process.env.BB_SMOKE_PACKAGE;
if (!bbPackage) throw new Error("BB_SMOKE_PACKAGE must point to the installed bb-app package");
const launcherEntry = join(bbPackage, "dist", "bb-app.js");
const cliEntry = join(bbPackage, "dist", "bb.js");
const dataDir = await mkdtemp(join(tmpdir(), "bb smoke with spaces "));
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}
const serverPort = await freePort();
let daemonPort = await freePort();
while (daemonPort === serverPort) daemonPort = await freePort();
const url = `http://127.0.0.1:${serverPort}`;
const env = {
  ...process.env,
  BB_DATA_DIR: dataDir,
  BB_SERVER_URL: url,
  BB_HOST_DAEMON_PORT: String(daemonPort),
  BB_TELEMETRY: "false",
  NODE_ENV: "production",
};
const cli = async (...args) =>
  (await run(process.execPath, [cliEntry, ...args], { env, timeout: 60000, windowsHide: true })).stdout;
let output = "";
const launcher = spawn(
  process.execPath,
  [
    launcherEntry,
    "--data-dir",
    dataDir,
    "--server-port",
    String(serverPort),
    "--host-daemon-port",
    String(daemonPort),
    "--bundled",
  ],
  { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
);
launcher.stdout.on("data", (chunk) => {
  output += chunk;
});
launcher.stderr.on("data", (chunk) => {
  output += chunk;
});
async function waitFor(description, check) {
  const deadline = Date.now() + 120000;
  let last;
  while (Date.now() < deadline) {
    if (launcher.exitCode !== null) throw new Error(`bb-app exited: ${launcher.exitCode}`);
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${description}: ${last instanceof Error ? last.message : "not ready"}`);
}
try {
  await waitFor("server health", async () => {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok && (await response.json()).ok === true;
  });
  await waitFor("host connection", async () => {
    const hosts = JSON.parse(await cli("machine", "list", "--json"));
    return hosts.length === 1 && hosts[0].status === "connected";
  });
  await cli("plugin", "build", resolve("."));
  await cli("plugin", "install", "--yes", resolve("."), "--json");
  await waitFor("Prime plugin and provider", async () => {
    const plugins = JSON.parse(await cli("plugin", "list", "--json")).plugins;
    const plugin = plugins.find((item) => item.id === "provider-prime");
    if (plugin?.status === "error") throw new Error(`Plugin failed: ${plugin.statusDetail}`);
    const providers = JSON.parse(await cli("provider", "list", "--all", "--json"));
    return plugin?.enabled && plugin.status === "running" && providers.some((item) => item.id === "prime");
  });
  console.log("bb loaded the Prime plugin and registered its provider");
} catch (error) {
  console.error("bb-app output:\n" + output);
  try {
    console.error(await cli("plugin", "logs", "provider-prime"));
  } catch {
    /* plugin may not be installed */
  }
  throw error;
} finally {
  if (launcher.exitCode === null) {
    if (process.platform === "win32") await run("taskkill", ["/pid", String(launcher.pid), "/T", "/F"]).catch(() => {});
    else launcher.kill();
  }
  await rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
