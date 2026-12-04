/** The prime TUI's agent states (agents_view): a session the daemon has loaded is running or idle, any other is inactive. */
export const AGENT_STATES = ["running", "idle", "inactive"] as const;
export type AgentState = (typeof AGENT_STATES)[number];
