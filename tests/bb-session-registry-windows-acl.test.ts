import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// These tests inspect Windows DACLs, not POSIX mode bits. The fixture is under the
// real profile so the default case inherits the profile's normal permissions.
const windows = process.platform === "win32" ? describe : describe.skip;
const homes: string[] = [];
const broadSids = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545"]);

type Ace = { sid: string; type: string; rights: number; inherited: boolean };
function acl(path: string): Ace[] {
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:REGISTRY_ACL_PATH
    $acl = if ([System.IO.Directory]::Exists($path)) {
      [System.IO.Directory]::GetAccessControl($path)
    } else {
      [System.IO.File]::GetAccessControl($path)
    }
    $entries = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
      @{ sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString(); rights = [int]$_.FileSystemRights; inherited = $_.IsInherited }
    })
    ConvertTo-Json -InputObject $entries -Compress
  `;
  return JSON.parse(
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, REGISTRY_ACL_PATH: path },
    }),
  ) as Ace[];
}

function broadAccess(path: string): Ace[] {
  // Ignore Synchronize and ReadPermissions alone; look for data or attribute rights.
  return acl(path).filter((ace) => broadSids.has(ace.sid) && ace.type === "Allow" && (ace.rights & 0x1ff) !== 0);
}

async function registry(home: string) {
  vi.resetModules();
  vi.doMock("node:os", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:os")>()),
    homedir: () => home,
  }));
  return import("../src/bb-session-registry.js");
}

windows("Windows session registry ACLs", () => {
  afterEach(() => {
    vi.doUnmock("node:os");
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it("does not expose a registry created under the profile's inherited ACL", async () => {
    const home = mkdtempSync(join(homedir(), "bb-registry-acl-"));
    homes.push(home);
    const { registerBbSession, SESSIONS_DIR } = await registry(home);
    registerBbSession("test", { socket: "test-socket", threadId: "test-thread" });
    expect({ directory: broadAccess(SESSIONS_DIR), file: broadAccess(join(SESSIONS_DIR, "test.json")) }).toEqual({
      directory: [],
      file: [],
    });
  }, 15000);
});
