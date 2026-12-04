/**
 * A bb thread another plugin or bb itself forked from a thread to do some work aside (bb's side chat, a draft rewrite): hidden, or owned by the
 * thread it was forked from. Its Prime session is not a session of its own to list, and its worker is let go when the thread is archived.
 */
export const isHiddenFork = (thread: {
  providerId: string;
  originKind: string | null;
  visibility: string;
  lifecycleOwnerThreadId: string | null;
}): boolean =>
  thread.providerId === "prime" &&
  thread.originKind === "fork" &&
  (thread.visibility === "hidden" || thread.lifecycleOwnerThreadId !== null);

/**
 * Which Prime worker to let go when a bb thread is archived or deleted: the one of a hidden fork that was indexed while the thread existed.
 * The event's own thread object is not consulted (it is not the full thread), only its id.
 */
export function forkWorkerToUnload(
  threadId: string,
  sessions: { sessionOf(threadId: string): string | null },
  hiddenForks: ReadonlyMap<string, string>,
): { sessionId: string; hostId: string } | null {
  const sessionId = sessions.sessionOf(threadId);
  const hostId = sessionId ? hiddenForks.get(sessionId) : undefined;
  return sessionId && hostId ? { sessionId, hostId } : null;
}
