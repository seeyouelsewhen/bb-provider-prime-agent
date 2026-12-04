import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ownModulePath = (): string => fileURLToPath(import.meta.url);
/** Which build this process runs: bb names a build's directory by its hash. */
export const ownBuildId = (): string => basename(dirname(ownModulePath()));
