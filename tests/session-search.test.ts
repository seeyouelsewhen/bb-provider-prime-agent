import { describe, expect, it } from "vitest";
import {
  fuzzyMatch,
  parseSearchQuery,
  scoreSearch,
  TIER_STRIDE,
  type SearchTargets,
} from "../src/ui/session-search.js";

// The cases are the prime TUI's own (pa-tui agents_view_search.rs and agents_view_state.rs tests).
const targets: SearchTargets = {
  name: "gatewayworker",
  id: "01a0b6b3-2e8d-71ab-b1c2-2a7db1bf8077",
  cwd: "/home/dev/work/prime-agent",
};
const score = (query: string, t: SearchTargets = targets) => scoreSearch(t, parseSearchQuery(query));

describe("session search", () => {
  it("ranks a name exact above a prefix above a substring above a fuzzy match", () => {
    const exact = score("gatewayworker")!;
    const prefix = score("gatewaywork")!;
    const substring = score("tewaywor")!;
    const fuzzy = score("gtwwr")!;
    expect(exact).toBeLessThan(prefix);
    expect(prefix).toBeLessThan(substring);
    expect(substring).toBeLessThan(fuzzy);
  });
  it("lets the shorter prefix win", () => {
    const short = score("run", { ...targets, name: "run books" })!;
    const long = score("run", { ...targets, name: "runway cleanup crew" })!;
    expect(short).toBeLessThan(long);
  });
  it("targets the id by paste, prefix and fragment, with the name primary", () => {
    expect(score("01a0b6b3")).not.toBeNull();
    expect(score("gtwy")!).toBeLessThan(score("b1c2")!);
    expect(score("01a0b6b3-2e8d-71ab-b1c2-2a7db1bf8077")!).toBeLessThan(score("gateway worker")!);
  });
  it("targets the cwd basename first, then the path", () => {
    expect(score("prime-agent")).not.toBeNull();
    expect(score("dev/work")).not.toBeNull();
  });
  it("matches name, id and cwd case-insensitively and never the first message, the transcript or file paths", () => {
    const record = { name: "RoSTER worker", id: "sess-alpha", cwd: "/home/u/API-server" };
    for (const query of ["alpha", "roster", "ROSTER", "api-server", "sess-al", "rtwr"])
      expect(score(query, record), query).not.toBeNull();
    for (const query of ["deploy the gateway", "GATEWAY PROBE", "alpha.jsonl", "parent.jsonl", "503", "zebra"])
      expect(score(query, record), query).toBeNull();
    for (const query of ["backoff", "deploy", "sessions", "jsonl"]) expect(score(query)).toBeNull();
  });
  it("needs every token to match, and keeps a quoted phrase contiguous", () => {
    expect(score("gatewaywork 01a0")).not.toBeNull();
    expect(score("gatewaywork zebra")).toBeNull();
    expect(scoreSearch(targets, parseSearchQuery('"gatewaywork" 01a0'))).not.toBeNull();
    expect(scoreSearch(targets, parseSearchQuery('"workgateway"'))).toBeNull();
  });
  it("matches everything at zero for an empty query", () => {
    expect(score("")).toBe(0);
  });
  it("keeps the strict fuzzy ceiling: a sprawling subsequence over a long name rejects, a compact one stays", () => {
    const sprawled = { ...targets, name: "primary agent session worker running in the forest temple of doom" };
    expect(score("podm", sprawled)).toBeNull();
    expect(score("prm", sprawled)).not.toBeNull();
  });
  it("ranks by the worst token's tier, not by the summed scores", () => {
    const strong = { name: "gw x 01a0b6b3", id: "ffff0000", cwd: "/home/u/ops" };
    const weak = { name: "gateway worker", id: "01a0b6b3", cwd: "/home/u/ops" };
    expect(score("01a0b6b3 gw", strong)!).toBeLessThan(score("01a0b6b3 gw", weak)!);
  });
  it("keeps a long fuzzy hit inside its tier", () => {
    const query = `${"x".repeat(500)}q`;
    const exact = score(query, { ...targets, name: query })!;
    const sprawl = score(query, { ...targets, name: `${"y".repeat(10)}${"x".repeat(500)}zq` })!;
    expect(exact).toBeGreaterThanOrEqual(TIER_STRIDE);
    expect(exact).toBeLessThan(4 * TIER_STRIDE);
    expect(sprawl).toBeGreaterThanOrEqual(4 * TIER_STRIDE);
    expect(exact).toBeLessThan(sprawl);
  });
  it("fuzzy-matches ordered subsequences with the exact match first, and retries a swapped letter and digit group", () => {
    expect(fuzzyMatch("", "anything")).toBe(0);
    expect(fuzzyMatch("abc", "ab")).toBeNull();
    expect(fuzzyMatch("model", "model")!).toBeLessThan(fuzzyMatch("mdl", "model")!);
    expect(fuzzyMatch("m1", "1m-model")).not.toBeNull();
  });
});
