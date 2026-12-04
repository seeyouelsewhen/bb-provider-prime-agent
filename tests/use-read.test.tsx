// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const refetch = vi.fn(async () => {});
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useRpcQuery: () => ({
    data: { sessions: [{ status: "working" }] },
    error: null,
    isFetching: false,
    refetch,
  }),
}));
const { useRead } = await import("../src/ui/rpc.js");

describe("useRead", () => {
  beforeEach(() => refetch.mockClear());

  it("reads through the query cache and re-reads only when asked", () => {
    const { result } = renderHook(() => useRead("roster", null));
    expect(refetch).not.toHaveBeenCalled();
    result.current.reload();
    expect(refetch).toHaveBeenCalledTimes(1);
  });
  it("passes through the data and an error message", () => {
    const { result } = renderHook(() => useRead("roster", null));
    expect(result.current.data).toEqual({ sessions: [{ status: "working" }] });
    expect(result.current.error).toBeNull();
  });
});
