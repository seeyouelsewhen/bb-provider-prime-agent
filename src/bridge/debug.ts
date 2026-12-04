import { appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Detail for tracing a move between builds: appended to the file `<tmp>/prime-bridge-debug` while that file exists. */
export function debug(message: string): void {
  const path = join(tmpdir(), "prime-bridge-debug");
  if (existsSync(path)) appendFileSync(path, `${new Date().toISOString()} ${process.pid} ${message}\n`);
}
