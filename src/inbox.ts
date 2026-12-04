// The inbox messages of a Prime session as bb rows. Prime only ships them as text (`[bash-done pid:N exit:K]`, `[agent-message from child:X]`, ...),
// so this file is the one place that reads that text; when Prime adds structured fields (`details.messages`), only `splitNotice`
// and `fromHeader` change. Anything that is not recognised stays a raw, muted row: nothing is dropped.
import type { NoticeView } from "./notice.js";

/** One message as the daemon delivers it: its class and the text with its bracketed header line first. */
export interface InboxMessage {
  class: string;
  text: string;
}

const SEP = " \u00b7 ";
const TITLE = 120;
const HEADER =
  /^\[(agent-message|bash-done|cell-done|heartbeat|child-exited|child-failed|factory-progress)\b([^\]]*)\]\s*$/;
const MUTED = { dark: "#71717a", light: "#a1a1aa" };

/** The first line cut for a row title. */
const gist = (text: string, max = TITLE): string => {
  const line =
    text
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}\u2026` : line;
};
/** A message from the parent carries the parent's session id, not a name. */
const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nameOf = (rest: string): string | undefined => {
  const name = nameFrom(rest);
  return name && sessionId.test(name) ? "parent" : name;
};
const nameFrom = (rest: string): string | undefined =>
  /(?:child:|from (?:(?:child|parent|sibling):)?)\s*([^\s\]:]+)/.exec(rest)?.[1];

/** Splits an inbox notice into its messages (a header line at the start of a block, then its text) and the summary line before them. */
export function splitNotice(text: string): { summary: string; messages: InboxMessage[] } {
  const lines = text.split("\n");
  const starts: number[] = [];
  lines.forEach((line, i) => {
    if (HEADER.test(line) && (i === 0 || !lines[i - 1]!.trim())) starts.push(i);
  });
  const summary = lines
    .slice(0, starts[0] ?? lines.length)
    .join("\n")
    .trim();
  const messages = starts.map((from, k) => {
    const block = lines
      .slice(from, starts[k + 1] ?? lines.length)
      .join("\n")
      .trim();
    return { class: HEADER.exec(lines[from]!)![1]!, text: block };
  });
  return { summary, messages };
}

/** The classes a count-only arrival notice names: `4 new messages (3 cell-done, 1 bash-done)` or `3 new bash-done messages`. */
function summaryClasses(summary: string): string[] {
  const paren = /\(([^)]*)\)/.exec(summary)?.[1];
  const named = paren ? [...paren.matchAll(/(?:\d+ )?([a-z]+(?:-[a-z]+)+)/g)].map((m) => m[1]!) : [];
  if (named.length) return named;
  const same = /new ([a-z]+(?:-[a-z]+)+) messages/.exec(summary)?.[1];
  return same ? [same] : [];
}

const LEADING =
  /^\[(agent-message|bash-done|cell-done|heartbeat|child-exited|child-failed|factory-progress)\b([^\]]*)\]\s*/;
/** The bracketed header at the start of a message, and the text after it. */
const body = (message: InboxMessage): { detail: string; rest: string } => {
  const m = LEADING.exec(message.text);
  return m
    ? { detail: m[2]!, rest: message.text.slice(m[0].length).trim() }
    : { detail: "", rest: message.text.trim() };
};

/** The row for one message. `task` is the background task it reports done, which the row replaces when that worked. */
export function messageView(message: InboxMessage): NoticeView {
  const { detail, rest } = body(message);
  const base = { customType: "inbox_message", tool: "inbox_message", text: rest };
  switch (message.class) {
    case "agent-message": {
      const name = nameOf(detail) ?? "unknown";
      const relation = /from (child|parent|sibling):/.exec(detail)?.[1];
      return {
        ...base,
        title: `From ${name}`,
        headline: gist(rest),
        glyph: "Mail",
        args: { class: "agent-message", from: name, ...(relation ? { relation } : {}) },
      };
    }
    case "bash-done": {
      const [, pid, exit] = /pid:(\d+) exit:(-?\d+)/.exec(detail) ?? [];
      const exitCode = exit === undefined ? undefined : Number(exit);
      const failed = exitCode !== undefined && exitCode !== 0;
      const command = /^Command: "?(.*?)"?$/m.exec(rest)?.[1];
      const output = rest.replace(/^Command:.*\n?/m, "").trim();
      return {
        ...base,
        text: output,
        title: failed ? "Background command failed" : "Background command finished",
        headline: [command ? gist(command, 80) : undefined, failed ? `exit ${exitCode}` : undefined]
          .filter(Boolean)
          .join(SEP),
        glyph: "Terminal",
        tint: failed ? undefined : MUTED,
        failed,
        ...(exitCode === undefined ? {} : { exitCode }),
        args: { class: "bash-done" },
        ...(pid
          ? {
              task: { taskId: `shell:${pid}`, status: failed ? ("failed" as const) : ("completed" as const) },
              quiet: true,
            }
          : {}),
      };
    }
    case "cell-done": {
      const [, id, status, duration] = /id:(\S+) status:(\w+)(?: duration:(\S+))?/.exec(detail) ?? [];
      const ok = status === "ok";
      const label = ok
        ? "Background cell finished"
        : status === "aborted"
          ? "Background cell aborted"
          : "Background cell failed";
      return {
        ...base,
        title: label,
        headline: duration ?? "",
        glyph: "Code",
        tint: ok ? MUTED : undefined,
        failed: !ok,
        args: { class: "cell-done" },
        ...(id
          ? {
              task: {
                taskId: `cell:${id}`,
                status: ok
                  ? ("completed" as const)
                  : status === "aborted"
                    ? ("interrupted" as const)
                    : ("failed" as const),
              },
              quiet: true,
            }
          : {}),
      };
    }
    case "heartbeat": {
      const schedule = /^:?\s*(.*?)\s+run#/.exec(detail)?.[1];
      return {
        ...base,
        title: "Woke up",
        headline: [schedule ? `every ${schedule.replace(/^every\s+/i, "")}` : undefined, gist(rest, 80)]
          .filter(Boolean)
          .join(SEP),
        glyph: "Clock",
        args: { class: "heartbeat" },
      };
    }
    case "child-exited":
    case "child-failed": {
      const name = nameOf(detail) ?? "unknown";
      const failed = message.class === "child-failed";
      const noReply = /no-reply/.test(detail);
      return {
        ...base,
        title: `From ${name}`,
        headline: failed ? `failed: ${gist(rest, 90)}` : noReply ? "ended without a reply" : "ended",
        glyph: "Mail",
        failed,
        tint: failed ? undefined : MUTED,
        args: { class: message.class, from: name, relation: "child" },
      };
    }
  }
  return {
    ...base,
    title: "Inbox message",
    headline: gist(rest),
    glyph: "Inbox",
    tint: MUTED,
    text: message.text,
    args: { class: message.class },
  };
}

/** One agent-mail burst (several replies in one notice) as a single row, each reply under its sender. */
function burstView(messages: InboxMessage[]): NoticeView {
  const views = messages.map(messageView);
  const names = views.map((v) => String(v.args?.from));
  return {
    customType: "inbox_message",
    tool: "inbox_message",
    title: `${views.length} replies`,
    headline: names.join(", "),
    glyph: "Mail",
    text: views.map((v, i) => `**${names[i]}**\n\n${v.text}`).join("\n\n---\n\n"),
    args: { class: "agent-message-burst", from: names.join(",") },
  };
}

/** The rows of one inbox notice: one per message, a muted summary when the notice only counts what is waiting, and the raw text when nothing is recognised. */
export function noticeRows(text: string, details: Record<string, unknown>): NoticeView[] {
  const { summary, messages } = splitNotice(text);
  if (messages.length) {
    const mail = messages.filter((m) => m.class === "agent-message");
    if (mail.length >= 3 && mail.length === messages.length) return [burstView(mail)];
    return messages.map(messageView);
  }
  const classes = summaryClasses(summary);
  const reminder = details.class === "reminder" || /reminder/.test(summary);
  if (classes.length && classes.every((c) => c === "bash-done" || c === "cell-done")) return [];
  if (classes.length || reminder) {
    const count = typeof details.count === "number" ? details.count : undefined;
    return [
      {
        customType: "inbox_message",
        tool: "inbox_message",
        title: reminder ? "Inbox reminder" : "Inbox",
        headline: reminder
          ? `${count ?? "some"} waiting`
          : `${count ?? ""} new ${[...new Set(classes)].join(", ")}`.trim(),
        glyph: "Inbox",
        tint: MUTED,
        text: "",
        args: { class: "summary" },
      },
    ];
  }
  return [
    {
      customType: "inbox_message",
      tool: "inbox_message",
      title: "Inbox message",
      headline: gist(text),
      glyph: "Inbox",
      tint: MUTED,
      text,
      args: { class: "unknown" },
    },
  ];
}
