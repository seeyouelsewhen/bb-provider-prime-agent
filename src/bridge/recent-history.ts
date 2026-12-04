// How much of an adopted session's transcript bb shows: the last turns, with the count of what is left out.

/** Turns (user prompts) kept; a session of thousands of messages would otherwise be one enormous replay. */
export const HISTORY_TURNS = 40;

/** The messages from the start of the last `HISTORY_TURNS` turns on. For a session that is working now the turn in progress (from the last user message) is left to the live stream. */
export function recentHistory<M extends { role: string }>(
  all: readonly M[],
  working: boolean,
): { messages: M[]; skipped: number } {
  let end = all.length;
  if (working) {
    for (let i = all.length - 1; i >= 0; i--)
      if (all[i]!.role === "user") {
        end = i;
        break;
      }
  }
  let start = 0;
  let turns = 0;
  for (let i = end - 1; i >= 0; i--)
    if (all[i]!.role === "user" && ++turns === HISTORY_TURNS) {
      start = i;
      break;
    }
  return { messages: all.slice(start, end), skipped: start };
}
