import { describe, expect, it } from "vitest";
import { containingProject, type ProjectFolder } from "../src/project-index.js";

const p = (projectId: string, path: string, hostId = "h"): ProjectFolder => ({
  projectId,
  name: projectId,
  hostId,
  path,
});

describe("the bb project of a session's folder", () => {
  const projects = [
    p("home-ish", "/Users/me/projects"),
    p("app", "/Users/me/projects/app"),
    p("other", "/srv/x"),
    p("remote", "/Users/me/projects/app", "h2"),
  ];
  it("is the folder's own project when there is one", () => {
    expect(containingProject(projects, "h", "/Users/me/projects/app/")).toMatchObject({
      exact: true,
      project: { projectId: "app" },
    });
  });
  it("is the nearest project above the folder, not a sibling with a shared prefix", () => {
    expect(containingProject(projects, "h", "/Users/me/projects/app/src/ui")).toMatchObject({
      exact: false,
      project: { projectId: "app" },
    });
    expect(containingProject(projects, "h", "/Users/me/projects/app2")).toMatchObject({
      project: { projectId: "home-ish" },
    });
  });
  it("is nothing for a folder no project holds, another machine's projects, or no folder", () => {
    expect(containingProject(projects, "h", "/Users/me")).toBeNull();
    expect(containingProject([p("a", "/a", "h2")], "h", "/a")).toBeNull();
    expect(containingProject(projects, "h", null)).toBeNull();
  });
});
