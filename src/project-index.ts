// Which bb project a Prime session's folder belongs to: the project whose folder is the session's folder, else the nearest project folder above it.

export interface ProjectFolder {
  projectId: string;
  name: string;
  hostId: string;
  /** Absolute path of the project's folder on that machine. */
  path: string;
}

const trimmed = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

/** The folder's own project (`exact`), else the project with the longest folder path that contains it. */
export function containingProject(
  projects: readonly ProjectFolder[],
  hostId: string,
  cwd: string | null,
): { project: ProjectFolder; exact: boolean } | null {
  if (!cwd) return null;
  const folder = trimmed(cwd);
  let best: ProjectFolder | null = null;
  for (const project of projects) {
    if (project.hostId !== hostId) continue;
    const root = trimmed(project.path);
    const holds = root === folder || (root === "/" ? false : folder.startsWith(`${root}/`));
    if (holds && (!best || trimmed(best.path).length < root.length)) best = project;
  }
  return best ? { project: best, exact: trimmed(best.path) === folder } : null;
}
