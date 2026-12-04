// Opens a Prime session as a bb thread in a bb project: the project's own checkout on the machine when it has one, otherwise the one bb makes for a new thread in that project (project-default), the way bb's own "new thread" does.
import type { ProjectFolder } from "./project-index.js";

/** The parts of bb's SDK this uses. */
export interface OpenSdk {
  projects: {
    create(args: {
      name: string;
      source: { type: "local_path"; hostId: string; path: string };
    }): Promise<{ id: string; name: string }>;
  };
  environments: {
    list(args: { hostId: string; projectId: string; limit: number }): Promise<{ id: string; projectId: string }[]>;
  };
  threads: { spawn(args: Record<string, unknown>): Promise<{ id: string }> };
}

export interface OpenRequest {
  hostId: string;
  cwd: string;
  title: string;
  sessionFile: string;
  /** The project the user chose; else the folder's own or nearest one. */
  chosen: ProjectFolder | undefined;
  addProject: boolean;
  /** A folder too broad to be a project. */
  homeLike: boolean;
  /** The session's own model (bb's selector string) and thinking level, so the thread shows what the session runs with. */
  model?: string;
  reasoningLevel?: string;
}

export async function openThread(
  sdk: OpenSdk,
  r: OpenRequest,
): Promise<{ threadId: string; createdProject: ProjectFolder | null }> {
  let project = r.chosen;
  let createdProject: ProjectFolder | null = null;
  if (!project && r.addProject) {
    if (r.homeLike)
      throw new Error(`${r.cwd} is too broad to add as a project; open the session in an existing project instead.`);
    const created = await sdk.projects.create({
      name: r.cwd.replace(/\/+$/, "").split("/").pop() || r.cwd,
      source: { type: "local_path", hostId: r.hostId, path: r.cwd },
    });
    project = createdProject = { projectId: created.id, name: created.name, hostId: r.hostId, path: r.cwd };
  }
  if (!project) throw new Error(`${r.cwd} is not in a bb project on this machine; choose a project to open it in.`);
  const [existing] = await sdk.environments.list({ hostId: r.hostId, projectId: project.projectId, limit: 1 });
  const thread = await sdk.threads.spawn({
    projectId: project.projectId,
    providerId: "prime",
    visibility: "visible",
    title: r.title,
    ...(r.model ? { model: r.model } : {}),
    ...(r.reasoningLevel ? { reasoningLevel: r.reasoningLevel } : {}),
    executionInputSources: {
      providerId: "explicit",
      ...(r.model ? { model: "explicit" } : {}),
      ...(r.reasoningLevel ? { reasoningLevel: "explicit" } : {}),
    },
    environment: existing ? { type: "reuse", environmentId: existing.id } : { type: "project-default" },
    pluginMetadata: { prime: { resumeSessionPath: r.sessionFile } },
    input: [
      { type: "text", text: `[bb thread opened on Prime session ${r.title}]`, visibility: "agent-only", mentions: [] },
    ],
  });
  return { threadId: thread.id, createdProject };
}
