import { build } from "esbuild";
import { describe, expect, it } from "vitest";

describe("the browser bundle", () => {
  it("builds from app.tsx without anything that only exists on a server (node: modules, fs)", async () => {
    const result = await build({
      entryPoints: ["app.tsx"],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      logLevel: "silent",
      external: [
        "@get-bb/*",
        "react",
        "react/*",
        "react-dom",
        "react-dom/*",
        "sonner",
        "@radix-ui/*",
        "class-variance-authority",
        "clsx",
        "tailwind-merge",
      ],
    });
    expect(result.errors).toEqual([]);
    expect(result.outputFiles[0]!.text).not.toMatch(/from "node:|require\("node:/);
  });
});
