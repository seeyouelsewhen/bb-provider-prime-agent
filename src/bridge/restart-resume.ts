import type { PromptInput } from "@get-bb/plugin-sdk/provider-bridge";

/** The turn bb queues after it restarts for a thread whose turn the restart cut off (setting "resume threads after restart"): "[bb system]\n\nbb restarted ...". */
export function isRestartResume(input: PromptInput[]): boolean {
  const text = input.map((part) => (part.type === "text" ? part.text : "")).join("");
  return /^\[bb system\]\s+bb restarted\b/.test(text);
}

export const RESTART_RESUME_NOTICE =
  "bb restarted, but this session is run by another client (or is a subagent of one), so bb did not send it a resume message. Its own turn was not stopped.";
