// Cells that only record something with Prime's own functions (collect subagents, delete one, schedule a heartbeat, set a goal, save a memory)
// read as one line and a few labelled rows, not as the Python reprs those functions return. Anything unrecognised keeps its raw output.
import { maskStringLiterals } from "./code-preview.js";
import { duration } from "./ui/format.js";

export type RecordKind =
  | "collect"
  | "deleteSubagent"
  | "heartbeatSet"
  | "heartbeatDelete"
  | "goalSet"
  | "goalDone"
  | "memory"
  | "compact";

const CALLS: [RecordKind, RegExp][] = [
  ["collect", /(?:^|[^\w.])rlm\.collect\s*\(/m],
  ["deleteSubagent", /(?:^|[^\w.])rlm\.delete_subagent\s*\(/m],
  ["heartbeatSet", /(?:^|[^\w.])rlm_heartbeat\.create\s*\(/m],
  ["heartbeatDelete", /(?:^|[^\w.])rlm_heartbeat\.delete\s*\(/m],
  ["goalSet", /(?:^|[^\w.])goal\.create\s*\(/m],
  ["goalDone", /(?:^|[^\w.])goal\.complete\s*\(/m],
  ["compact", /(?:^|[^\w.])compact\.run\s*\(/m],
  ["memory", /(?:^|[^\w.])rlm\.harness\.(?:create|update|delete)_memory\s*\(/m],
];

/** The record call a cell makes, from its calls (not text inside strings). */
export function recordKind(code: string): RecordKind | undefined {
  const calls = maskStringLiterals(code);
  return CALLS.find(([, re]) => re.test(calls))?.[0];
}

export interface RecordView {
  label: [pending: string, completed: string];
  glyph: string;
  title?: string;
  /** Labelled rows replacing the raw output; `undefined` keeps the raw output. */
  output?: string;
  muted?: boolean;
}

const clip = (text: string, max = 60) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}\u2026` : text);
/** The first string literal argument of the call. */
const firstLiteral = (code: string, call: RegExp): string | undefined => {
  const at = call.exec(code);
  if (!at) return undefined;
  return /["']((?:\\.|(?!["']).)+)["']/.exec(code.slice(at.index + at[0].length))?.[1];
};
/** `RLMChildResult(rlm_child_id='sub-1', session_name='kid-a', ..., status='done', ..., answer_preview='Done.', ..., duration_ms=2311, ...)` rows. */
export function collectRows(text: string): { name: string; status: string; took?: string; answer?: string }[] {
  return [...text.matchAll(/RLMChildResult\((.*?)\)(?=,\s*RLMChildResult\(|\]|\s*$)/gs)].flatMap((m) => {
    const body = m[1]!;
    const name = /session_name='([^']*)'/.exec(body)?.[1] ?? /rlm_child_id='([^']*)'/.exec(body)?.[1];
    const status = /\bstatus='([^']*)'/.exec(body)?.[1];
    if (!name || !status) return [];
    const ms = /duration_ms=(\d+)/.exec(body)?.[1];
    const answer = /answer_preview='((?:\\.|[^'])*)'/.exec(body)?.[1];
    return [
      {
        name,
        status,
        ...(ms ? { took: duration(Number(ms)) } : {}),
        ...(answer ? { answer: answer.replace(/\\n/g, " ") } : {}),
      },
    ];
  });
}

/** The row for a record call once it settled, from its code and the texts it printed or returned. */
export function recordView(kind: RecordKind, code: string, text: string): RecordView | undefined {
  switch (kind) {
    case "collect": {
      const rows = collectRows(text);
      if (!rows.length) return undefined;
      return {
        label: ["Collecting", "Subagents"],
        glyph: "UserRound",
        title: `\u00b7 ${rows.map((r) => `${r.name} ${r.status}`).join(" \u00b7 ")}`,
        output: rows
          .map((r) => [r.name, r.status, r.took, r.answer ? clip(r.answer, 80) : undefined].filter(Boolean).join("  "))
          .join("\n"),
      };
    }
    case "deleteSubagent": {
      const name = firstLiteral(code, /rlm\.delete_subagent\s*\(/);
      return {
        label: ["Deleting subagent", "Deleted subagent"],
        glyph: "UserRound",
        ...(name ? { title: `\u00b7 ${name}` } : {}),
        output: "",
        muted: true,
      };
    }
    case "heartbeatSet": {
      const label = /'label': '([^']*)'/.exec(text)?.[1] ?? firstLiteral(code, /label\s*=\s*/);
      const when = /'expression': '([^']*)'/.exec(text)?.[1] ?? /interval\s*=\s*["']([^"']*)["']/.exec(code)?.[1];
      const next = /'next_run_at': '([^']*)'/.exec(text)?.[1];
      return {
        label: ["Scheduling heartbeat", "Scheduled heartbeat"],
        glyph: "Clock",
        title: `\u00b7 ${[label, when].filter(Boolean).join(" \u00b7 ")}`,
        output: [
          label ? `Heartbeat: ${label}` : undefined,
          when ? `Schedule: ${when}` : undefined,
          next ? `Next run: ${next}` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
        muted: true,
      };
    }
    case "heartbeatDelete": {
      const label = /'label': '([^']*)'/.exec(text)?.[1];
      return {
        label: ["Removing heartbeat", "Removed heartbeat"],
        glyph: "Clock",
        ...(label ? { title: `\u00b7 ${label}` } : {}),
        output: "",
        muted: true,
      };
    }
    case "goalSet": {
      const objective = firstLiteral(code, /goal\.create\s*\(/);
      return {
        label: ["Setting goal", "Set goal"],
        glyph: "Target",
        ...(objective ? { title: `\u00b7 ${clip(objective)}` } : {}),
        output: "",
        muted: true,
      };
    }
    case "goalDone":
      return { label: ["Completing goal", "Goal complete"], glyph: "Target", output: "", muted: true };
    case "compact": {
      const scheduled = /'scheduled': (True|False)/.exec(text)?.[1];
      if (!scheduled) return undefined;
      const reason = /'reason': '([^']*)'/.exec(text)?.[1];
      return {
        label: ["Scheduling compaction", scheduled === "True" ? "Compaction scheduled" : "Compaction not scheduled"],
        glyph: "Layers",
        ...(scheduled === "False" && reason ? { title: `\u00b7 ${reason}` } : {}),
        output: "",
        muted: true,
      };
    }
    case "memory": {
      const title = firstLiteral(code, /_memory\s*\(/);
      const global = /global_\s*=\s*True/.test(code);
      return {
        label: ["Saving memory", "Saved memory"],
        glyph: "Sparkles",
        title: `\u00b7 ${[title, global ? "(global)" : "(local)"].filter(Boolean).join(" ")}`,
        output: "",
        muted: true,
      };
    }
  }
}
