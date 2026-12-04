// How bb shows the daemon's displayed `custom` transcript rows (inbox notices, agent mail, slash results, refinement outcomes, ...):
// the port of pa-tui custom_message/{mod,refinement,injected_prompt}.rs onto one bb row each. Pure functions of the wire message.
import { formatDuration } from "./cell.js";
import { messageView, noticeRows } from "./inbox.js";

export interface CustomMessage {
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: Record<string, unknown>;
}
/** One bb row: the header text, the body shown when the row is opened, and what the row reports. */
export interface NoticeView {
  customType: string;
  title: string;
  text: string;
  glyph: string;
  failed?: boolean;
  exitCode?: number;
  /** The row's headline after its label, the tool name its body renderer is picked by, a muted tint, and what the renderer needs (sender, class). */
  headline?: string;
  tool?: string;
  tint?: { dark: string; light: string };
  args?: Record<string, unknown>;
  /** The row only says that its background task is done: it is left out when the task's own row showed that, and succeeded. */
  quiet?: boolean;
  /** The background task the row reports done (`shell:<pid>` or `cell:<id>`) and how it ended. */
  task?: { taskId: string; status: "completed" | "failed" | "interrupted" };
}

const TITLE_MAX = 160;
const SEP = " \u00b7 ";
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const clip = (text: string): string => {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}\u2026` : line;
};

/** `readCustomText`: a string, or text blocks joined with newlines (other blocks read `[image]`). */
export function customText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (record(b).type === "text" ? (str(record(b).text) ?? "") : "[image]")).join("\n");
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The counterpart's display name: session name, active session id, client id, session id. */
function counterpart(from: unknown): string {
  const f = record(from);
  return (
    ["sessionName", "activeSessionId", "clientId", "sessionId"].map((k) => str(f[k])).find((n) => n?.trim()) ??
    "unknown"
  );
}

const NOUNS: Record<string, [string, string]> = {
  memory: ["Memory", "note"],
  prompt: ["Instructions", "instruction"],
  skill: ["Skills", "skill"],
  subagent: ["Subagents", "subagent"],
};
const DONE: Record<string, string> = { create: "added", update: "updated", delete: "deleted" };

/** What a refinement did, in the owner's words ("Memory updated", "1 note deleted"): never "harness", never an id. */
function refinementLine(
  edits: Record<string, unknown>[],
  rollbackOf: string | undefined,
): { title: string; headline: string; failed: boolean } {
  const applied = edits.filter((e) => e.applied === true);
  const kinds = [...new Set(edits.map((e) => str(e.kind) ?? ""))];
  const subject = kinds.length === 1 ? (NOUNS[kinds[0]!]?.[0] ?? "Settings") : "Memory and instructions";
  if (edits.length === 0)
    return {
      title: `${subject === "Settings" ? "Memory" : subject} unchanged`,
      headline: "no edits applied",
      failed: false,
    };
  if (applied.length === 0)
    return {
      title: `${subject} ${rollbackOf ? "rollback" : "update"} failed`,
      headline: `0/${edits.length} edits applied`,
      failed: true,
    };
  const n = applied.length;
  const noun = kinds.length === 1 ? (NOUNS[kinds[0]!]?.[1] ?? "edit") : "edit";
  const actions = [...new Set(applied.map((e) => DONE[str(e.action) ?? ""] ?? "changed"))];
  const what = `${n} ${plural(n, noun, `${noun}s`)} ${actions.length === 1 ? actions[0] : "changed"}`;
  if (n < edits.length)
    return {
      title: `${subject} ${rollbackOf ? "partly rolled back" : "partly updated"}`,
      headline: `${n}/${edits.length} edits applied`,
      failed: false,
    };
  return { title: `${subject} ${rollbackOf ? "rolled back" : "updated"}`, headline: what, failed: false };
}

const EDIT_FIELDS: [string, string][] = [
  ["title", "Title"],
  ["content", "Description"],
  ["path", "Path"],
  ["reference", "Reference"],
  ["arguments", "Arguments"],
  ["metadata", "Metadata"],
];
/** A field's rows: strings split on newlines, objects one JSON row, anything else none. */
function fieldLines(value: unknown): string[] {
  if (typeof value === "string") return value ? value.split("\n") : [];
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return Object.keys(value).length ? [JSON.stringify(value)] : [];
  return [];
}
/** One edit as short lines: what happened to which note, why, and for an update only the fields that changed. */
function refinementEdit(edit: Record<string, unknown>, fallbackScope: string): string[] {
  const before = record(edit.before),
    after = record(edit.after);
  const scope = str(after.scope) ?? str(before.scope) ?? fallbackScope;
  const applied = edit.applied === true;
  const action = str(edit.action) ?? "",
    kind = str(edit.kind) === "prompt" ? "instruction" : (str(edit.kind) ?? "");
  const name = str(after.title) ?? str(before.title) ?? str(edit.id) ?? "";
  const where = scope === "global" ? "global " : "";
  const head = applied
    ? `${{ create: "Added", update: "Updated" }[action] ?? "Deleted"}: ${where}${kind} ${name}`
    : `Could not ${action}: ${where}${kind} ${name}${str(edit.error) ? ` (${str(edit.error)})` : ""}`;
  const lines = [head];
  if (str(edit.reason)) lines.push(`  ${str(edit.reason)}`);
  if (applied && action === "update") {
    for (const [key, label] of EDIT_FIELDS) {
      const removed = fieldLines(before[key]),
        added = fieldLines(after[key]);
      if (removed.join("\n") !== added.join("\n"))
        lines.push(`  ${label}:`, ...removed.map((l) => `    - ${l}`), ...added.map((l) => `    + ${l}`));
    }
  }
  return lines;
}

function refinement(m: CustomMessage, details: Record<string, unknown>): NoticeView {
  const edits = (Array.isArray(details.edits) ? details.edits : []).map(record);
  const rollbackOf = str(details.rollbackOf);
  const scope = str(details.scope) ?? "local";
  const line = refinementLine(edits, rollbackOf);
  const text = [
    ...edits.flatMap((e) => refinementEdit(e, scope)),
    ...(str(details.summary) ? ["", str(details.summary)] : []),
  ]
    .join("\n")
    .trim();
  return {
    customType: "refinement_outcome",
    title: line.title,
    headline: line.headline,
    text,
    glyph: "Sparkles",
    failed: line.failed,
  };
}

function heartbeatSchedule(schedule: string | undefined): string {
  const trimmed = schedule?.trim() ?? "";
  const compact = trimmed.replace(/^every\s+/i, "");
  return !compact || compact === "prompt" ? "scheduled" : `every ${compact}`;
}
const GOAL_LABELS: Record<string, string> = {
  continuation: "Goal continuation",
  budget_limit: "Goal budget limit",
  objective_updated: "Goal updated",
};

/** The rows for one `role: custom` message: an inbox notice is one row per message it carries, any other message one row. */
export function noticeViews(m: CustomMessage): NoticeView[] {
  if (m.display !== false && m.customType === "inbox_notice")
    return noticeRows(customText(m.content), record(m.details));
  const view = noticeView(m);
  return view ? [view] : [];
}

/** The row for one `role: custom` message, or undefined when bb shows nothing for it. */
export function noticeView(m: CustomMessage): NoticeView | undefined {
  const customType = m.customType ?? "";
  // The echo is what the user typed, a rename shows as the thread name; the compaction and provider-retry outcomes are already live as `provider.warning` / `provider.error` from their events.
  if (
    m.display === false ||
    customType === "session_slash_command" ||
    customType === "compaction_outcome" ||
    customType === "provider_retry_outcome" ||
    customType === "session_renamed"
  )
    return undefined;
  const details = record(m.details);
  const text = customText(m.content);
  const row = (title: string, glyph: string, extra: Partial<NoticeView> = {}): NoticeView => ({
    customType,
    title: clip(title) || customType,
    text,
    glyph,
    ...extra,
  });
  switch (customType) {
    case "session_slash_command_result": {
      const severity = str(details.severity);
      return row(text, severity === "error" || severity === "warning" ? "TriangleAlert" : "Info", {
        failed: severity === "error",
      });
    }
    case "model_prompt_error":
    case "skill_problems":
    case "model_resolution_warning":
      return row(text, "TriangleAlert");
    case "refinement_outcome":
      return refinement(m, details);
    case "agent_message":
      if (str(details.id) === undefined || str(details.message) === undefined) break;
      return {
        ...messageView({
          class: "agent-message",
          text: `[agent-message from ${counterpart(details.from)}]\n\n${str(details.message)!}`,
        }),
        customType,
      };
    case "rlm_child_terminal_notice":
    case "rlm_child_failure": {
      return {
        ...messageView({ class: customType === "rlm_child_failure" ? "child-failed" : "child-exited", text }),
        customType,
      };
    }
    case "async_bash_completion": {
      const exitCode = typeof details.exitCode === "number" ? details.exitCode : undefined;
      const pid = typeof details.pid === "number" ? details.pid : undefined;
      const failed = exitCode !== undefined && exitCode !== 0;
      return row(
        failed ? `Background shell command failed${SEP}exit ${exitCode}` : "Background shell command finished",
        "Terminal",
        {
          failed,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(pid === undefined ? {} : { task: { taskId: `shell:${pid}`, status: failed ? "failed" : "completed" } }),
        },
      );
    }
    case "async_background_cell": {
      const status = str(details.status) ?? "ok";
      const label =
        status === "ok"
          ? "Background cell finished"
          : status === "aborted"
            ? "Background cell aborted"
            : "Background cell failed";
      const ms = typeof details.durationMs === "number" ? details.durationMs : undefined;
      const cellId = str(details.cellId);
      return row(ms === undefined ? label : `${label}${SEP}${formatDuration(ms)}`, "Code", {
        failed: status !== "ok",
        ...(cellId
          ? {
              task: {
                taskId: `cell:${cellId}`,
                status: status === "ok" ? "completed" : status === "aborted" ? "interrupted" : "failed",
              },
            }
          : {}),
      });
    }
    case "factory_progress_notice": {
      const kind = str(details.kind) ?? "progress";
      const run = str(details.runId);
      return row(`Factory run ${kind.replace(/_/g, " ")}${run ? `${SEP}${run}` : ""}`, "Workflow", {
        failed: kind !== "finished",
      });
    }
    case "heartbeat_prompt":
      return row(`Heartbeat prompt${SEP}${heartbeatSchedule(str(details.schedule))}`, "Clock");
    case "goal_context": {
      const objective = str(details.objective)?.split(/\s+/).join(" ");
      return row(
        `${GOAL_LABELS[str(details.kind) ?? ""] ?? "Goal context"}${objective ? `${SEP}${objective}` : ""}`,
        "Target",
      );
    }
    case "ipython_state_restored":
      return row(details.restored === false ? "Started fresh Python kernel" : "Restored Python kernel state", "Code", {
        text: "",
      });
    case "python_skills_unavailable": {
      const skills = (Array.isArray(details.skills) ? details.skills : []).filter(
        (s): s is string => typeof s === "string",
      );
      return row(`Python skills unavailable${skills.length ? `${SEP}${skills.join(", ")}` : ""}`, "TriangleAlert");
    }
  }
  return row(`[${customType}]`, "Info");
}
