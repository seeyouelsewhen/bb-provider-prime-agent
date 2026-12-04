import { describe, expect, it, vi } from "vitest";
import { openThread, type OpenRequest, type OpenSdk } from "../src/open-thread.js";

function fake(envs: { id: string; projectId: string }[] = []) {
  const calls: string[] = [];
  const create = vi.fn(async (a: { name: string }) => (calls.push("project"), { id: "proj_new", name: a.name }));
  const list = vi.fn(async () => (calls.push("envs"), envs));
  const spawn = vi.fn(async (_args: Record<string, unknown>) => (calls.push("spawn"), { id: "thr_1" }));
  const sdk: OpenSdk = { projects: { create }, environments: { list }, threads: { spawn } };
  return { sdk, calls, create, spawn };
}
const base: OpenRequest = {
  hostId: "h",
  cwd: "/Users/me/projects",
  title: "t",
  sessionFile: "/s.jsonl",
  chosen: undefined,
  addProject: false,
  homeLike: false,
};
const spawned = (spawn: { mock: { calls: unknown[][] } }) => spawn.mock.calls[0]![0] as Record<string, unknown>;

describe("open a Prime session as a bb thread", () => {
  it("adds the folder as a project, then lets bb make the project's default environment, then spawns the thread", async () => {
    const { sdk, calls, spawn } = fake([]);
    const result = await openThread(sdk, { ...base, addProject: true });
    expect(calls).toEqual(["project", "envs", "spawn"]);
    expect(result).toMatchObject({ threadId: "thr_1", createdProject: { projectId: "proj_new", name: "projects" } });
    expect(spawned(spawn)).toMatchObject({
      projectId: "proj_new",
      providerId: "prime",
      environment: { type: "project-default" },
      pluginMetadata: { prime: { resumeSessionPath: "/s.jsonl" } },
    });
  });
  it("uses a project that exists without a checkout on this machine the same way, creating no project", async () => {
    const { sdk, create, spawn } = fake([]);
    await openThread(sdk, {
      ...base,
      chosen: { projectId: "p", name: "projects", hostId: "h", path: "/Users/me/projects" },
    });
    expect(create).not.toHaveBeenCalled();
    expect(spawned(spawn)).toMatchObject({ projectId: "p", environment: { type: "project-default" } });
  });
  it("opens the thread with the session's own model and thinking level, as explicit choices", async () => {
    const { sdk, spawn } = fake([{ id: "env_1", projectId: "p" }]);
    await openThread(sdk, {
      ...base,
      chosen: { projectId: "p", name: "n", hostId: "h", path: "/x" },
      model: '["anthropic","claude-opus-5-5"]',
      reasoningLevel: "medium",
    });
    expect(spawned(spawn)).toMatchObject({
      model: '["anthropic","claude-opus-5-5"]',
      reasoningLevel: "medium",
      executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit" },
    });
  });
  it("reuses the project's checkout when it has one", async () => {
    const { sdk, spawn } = fake([{ id: "env_1", projectId: "p" }]);
    await openThread(sdk, { ...base, chosen: { projectId: "p", name: "n", hostId: "h", path: "/x" } });
    expect(spawned(spawn)).toMatchObject({ environment: { type: "reuse", environmentId: "env_1" } });
  });
  it("refuses to add a home directory, and says to choose a project when none is chosen or added", async () => {
    const { sdk, spawn } = fake();
    await expect(openThread(sdk, { ...base, cwd: "/Users/me", homeLike: true, addProject: true })).rejects.toThrow(
      "too broad",
    );
    await expect(openThread(sdk, base)).rejects.toThrow("choose a project");
    expect(spawn).not.toHaveBeenCalled();
  });
});
