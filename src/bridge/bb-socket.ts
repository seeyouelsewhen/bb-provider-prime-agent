// One JSON-lines Unix socket per bridge: the kernel's `bb` module sends {method, params} per connection and reads one reply; the connection stays open until the reply (an `ask_user` reply waits for the user).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isUserQuestionPendingInteractionResolution,
  pendingInteractionResolutionSchema,
  type BridgeJsonRpcResponse,
  type DeltaItemKey,
  type DeltaItemShape,
  type DynamicTool,
  type ThreadEventItemPresentation,
  type ThreadDelta,
  type UserQuestionPendingInteractionPayload,
} from "@get-bb/plugin-sdk/provider-bridge";
import { operationId } from "./session-state.js";
import { toolPresentation } from "../delta-translation.js";
import type { PrimeEvent } from "../events.js";

export interface BbResult {
  content: string;
  isError?: boolean;
}
import type { SkillCallEvent } from "../skill-calls.js";
export interface BbHandlers {
  tools: DynamicTool[];
  call(name: string, args: Record<string, unknown>): Promise<BbResult>;
  /** Resolves with the answer text, however long the user takes. */
  askUser(
    question: string,
    options: { label: string; description?: string }[] | undefined,
    allowFreeText: boolean,
  ): Promise<string>;
  /** Several questions in one card; resolves with the answer text of each question id. */
  askForm(questions: FormQuestion[]): Promise<Record<string, string | string[]>>;
  /** The current plan, shown in bb's todo panel. */
  plan(steps: PlanStep[]): void;
  notify(text: string): void;
  /** A chunk of the running cell's stdout/stderr, batched by the kernel. */
  stream(text: string): void;
  /** One successful `edit()` in the kernel: the file and the replaced text. */
  diff(path: string, oldText: string, newText: string): void;
  /** The skills whose calls the kernel reports (the user's and the project's, not Prime's own): module name -> the skill's directory. */
  skills(): Record<string, string> | Promise<Record<string, string>>;
  /** The start or the end of one call to a skill's function, as the kernel saw it. */
  skillCall(event: SkillCallEvent): void | Promise<void>;
}
export interface FormQuestion {
  id: string;
  prompt: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multi: boolean;
  required: boolean;
  freeText: boolean;
}
export interface PlanStep {
  step: string;
  status: "pending" | "active" | "completed" | "failed";
}
const STEP_STATUSES = new Set(["pending", "active", "completed", "failed"]);
/** The kernel sends plain strings or {step, status}; anything else is refused with a message the agent can act on. */
export function planSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error("plan needs a non-empty list of steps");
  return raw.map((entry): PlanStep => {
    if (typeof entry === "string" && entry.trim()) return { step: entry.trim(), status: "pending" };
    const { step, status = "pending" } = (entry ?? {}) as { step?: unknown; status?: unknown };
    if (typeof step !== "string" || !step.trim() || typeof status !== "string" || !STEP_STATUSES.has(status))
      throw new Error('each plan step is a string or {"step": str, "status": pending|active|completed|failed}');
    return { step: step.trim(), status: status as PlanStep["status"] };
  });
}
/** Options as the kernel sends them: plain strings, or {label, description}. */
export function optionList(raw: unknown, owner: string): { label: string; description?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options = raw.map((o) => {
    const { label, description } =
      typeof o === "string" ? { label: o, description: undefined } : ((o ?? {}) as Record<string, unknown>);
    if (typeof label !== "string" || !label) throw new Error(`${owner} has an option without a label`);
    return { label, ...(typeof description === "string" && description ? { description } : {}) };
  });
  return options.length ? options : undefined;
}
/** The kernel's question dicts, checked and given bb's defaults. */
export function formQuestions(raw: unknown): FormQuestion[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error("ask_form needs a non-empty list of questions");
  const seen = new Set<string>();
  return raw.map((entry, index): FormQuestion => {
    const q = (entry ?? {}) as Record<string, unknown>;
    const id = typeof q.id === "string" && q.id ? q.id : `q${index + 1}`;
    if (typeof q.prompt !== "string" || !q.prompt.trim()) throw new Error(`question ${id} needs a prompt`);
    if (seen.has(id)) throw new Error(`question id ${id} is used twice`);
    seen.add(id);
    const options = optionList(q.options, `question ${id}`);
    return {
      id,
      prompt: q.prompt,
      ...(typeof q.header === "string" && q.header ? { header: q.header } : {}),
      ...(options?.length ? { options } : {}),
      multi: q.multi === true,
      required: q.required !== false,
      freeText: q.free_text === undefined ? !options?.length : q.free_text === true,
    };
  });
}
const request = (raw: unknown) => raw as { method?: unknown; params?: Record<string, unknown> };

export function bbSocketPath(thread: string): string {
  return join(tmpdir(), `bb-prime-${operationId(thread).slice(0, 16)}.sock`);
}

export const text = (result: BbResult): string => {
  if (result.isError) throw new Error(result.content);
  return result.content;
};
async function dispatch(h: BbHandlers, raw: unknown, beforeTools?: () => Promise<void>): Promise<unknown> {
  const { method, params = {} } = request(raw);
  switch (method) {
    case "tools":
      await beforeTools?.();
      return h.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    case "notify":
      h.notify(String(params.text));
      return null;
    case "stream":
      h.stream(String(params.text));
      return null;
    case "diff":
      h.diff(String(params.path), String(params.old_str), String(params.new_str));
      return null;
    case "call":
      return text(await h.call(String(params.name), (params.args ?? {}) as Record<string, unknown>));
    case "skills":
      return h.skills();
    case "skill_call":
      await h.skillCall(params as unknown as SkillCallEvent);
      return null;
    case "plan":
      h.plan(planSteps(params.steps));
      return null;
    case "ask_form":
      return h.askForm(formQuestions(params.questions));
    case "ask_user":
      return h.askUser(
        String(params.question),
        optionList(params.options, "the question"),
        params.allow_free_text !== false,
      );
    default:
      throw new Error(`unknown bb method ${String(method)}`);
  }
}

/** `beforeTools` runs before a `tools` or `call` request is answered (a subagent waits there for bb to bind its thread). */
export function serveBb(
  path: string,
  handlers: BbHandlers,
  beforeTools?: () => Promise<void>,
  ready?: (endpoint: string) => void,
): NetServer {
  const windows = process.platform === "win32";
  const token = windows ? randomBytes(32).toString("hex") : undefined;
  if (!windows) rmSync(path, { force: true });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    socket.on("error", () => {});
    if (windows && sockets.size >= 128) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending = true;
    const deadline = windows ? setTimeout(() => socket.destroy(), 10_000) : undefined;
    const finishRequest = () => {
      if (!pending) return;
      pending = false;
      if (deadline) clearTimeout(deadline);
    };
    socket.on("close", finishRequest);
    let buffer = "";
    let bytes = 0;
    let authenticated = !windows;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (!pending) return;
      if (!authenticated) {
        const newline = chunk.indexOf("\n");
        const prefix = newline < 0 ? chunk : chunk.slice(0, newline);
        if (buffer.length + prefix.length > 64) {
          socket.destroy();
          return;
        }
        buffer += prefix;
        if (newline < 0) return;
        const actual = Buffer.from(buffer);
        const expected = Buffer.from(token!);
        buffer = "";
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          socket.end(JSON.stringify({ error: "unauthorized" }) + "\n");
          return;
        }
        authenticated = true;
        chunk = chunk.slice(newline + 1);
      }
      bytes += Buffer.byteLength(chunk);
      if (windows && bytes > 16 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      finishRequest();
      const line = buffer.slice(0, newline);
      buffer = "";
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        socket.end(JSON.stringify({ error: `invalid bb request: ${(error as Error).message}` }) + "\n");
        return;
      }
      dispatch(handlers, raw, beforeTools).then(
        (result) => socket.end(JSON.stringify({ result }) + "\n"),
        (error: Error) => socket.end(JSON.stringify({ error: error.message }) + "\n"),
      );
    });
  });
  const close = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    const result = close(callback);
    for (const socket of sockets) socket.destroy();
    return result;
  }) as typeof server.close;
  server.on("close", () => {
    if (!windows) rmSync(path, { force: true });
  });
  if (windows) {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address !== "string") ready?.(`tcp:127.0.0.1:${address.port}:${token}`);
    });
  } else {
    server.listen(path, () => ready?.(path));
  }
  return server;
}

export function userQuestion(
  question: string,
  options: { label: string; description?: string }[] | undefined,
  allowFreeText: boolean,
): UserQuestionPendingInteractionPayload {
  return {
    kind: "user_question",
    questions: [
      {
        id: "q",
        prompt: question,
        multiSelect: false,
        allowFreeText,
        required: true,
        ...(options?.length
          ? {
              options: options.map((o) => ({
                value: o.label,
                label: o.label,
                ...(o.description ? { description: o.description } : {}),
              })),
            }
          : {}),
      },
    ],
  };
}
/** The tab label of a question with no header: its first words. */
const shortLabel = (prompt: string): string => {
  const words = prompt.trim().split(/\s+/);
  let label = "";
  for (const word of words) {
    if (label && label.length + word.length >= 24) break;
    label = label ? `${label} ${word}` : word;
  }
  return label.replace(/[?:.,;]+$/, "");
};
export function userForm(questions: FormQuestion[]): UserQuestionPendingInteractionPayload {
  return {
    kind: "user_question",
    questions: questions.map((q) => ({
      id: q.id,
      prompt: q.prompt,
      shortLabel: q.header || shortLabel(q.prompt),
      multiSelect: q.multi,
      allowFreeText: q.freeText,
      required: q.required,
      ...(q.options
        ? {
            options: q.options.map((o) => ({
              value: o.label,
              label: o.label,
              ...(o.description ? { description: o.description } : {}),
            })),
          }
        : {}),
    })),
  };
}
/** The answer to each question of a form: the chosen options, or the free text; a multi-select question answers a list. */
export function formAnswers(resolution: unknown, questions: FormQuestion[]): Record<string, string | string[]> {
  const parsed = pendingInteractionResolutionSchema.parse(resolution);
  if (!isUserQuestionPendingInteractionResolution(parsed))
    throw new Error("bb answered the questions with a non-answer resolution");
  return Object.fromEntries(
    questions.map((q) => {
      const answer = parsed.answers[q.id];
      const chosen = answer?.selected ?? [];
      const free = answer?.freeText ?? "";
      return [q.id, q.multi ? (free ? [...chosen, free] : chosen) : chosen.length ? chosen.join(", ") : free];
    }),
  );
}
export function answerText(resolution: unknown): string {
  const parsed = pendingInteractionResolutionSchema.parse(resolution);
  if (!isUserQuestionPendingInteractionResolution(parsed))
    throw new Error("bb answered the question with a non-answer resolution");
  const answer = parsed.answers.q;
  return answer?.selected.length ? answer.selected.join(", ") : (answer?.freeText ?? "");
}

/** Bridge -> runtime `interaction/request` calls, resolved by the JSON-RPC response with the same id. */
export function createInteractionRequester(
  send: (request: { jsonrpc: "2.0"; id: string; method: "interaction/request"; params: unknown }) => void,
) {
  const pending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  let counter = 0;
  return {
    pending: (): number => pending.size,
    request(params: unknown): Promise<unknown> {
      const id = `interaction-${++counter}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ jsonrpc: "2.0", id, method: "interaction/request", params });
      });
    },
    handleResponse(response: BridgeJsonRpcResponse): boolean {
      const entry = pending.get(String(response.id));
      if (!entry) return false;
      pending.delete(String(response.id));
      if ("error" in response) entry.reject(new Error(response.error.message ?? "interaction request failed"));
      else entry.resolve(response.result);
      return true;
    },
  };
}

/** The transcript row for one bb call, nested under the kernel cell (`parentRef`) that made it. */
export function bbToolOpen(
  key: DeltaItemKey,
  tool: string,
  args: Record<string, unknown>,
  providerTurnId: string | undefined,
  presentation?: ThreadEventItemPresentation,
): ThreadDelta {
  return {
    kind: "item.open",
    key,
    item: { type: "tool", server: "bb", tool, args },
    presentation: presentation ?? toolPresentation(tool, "bb")!,
    ...(providerTurnId ? { providerTurnId } : {}),
  };
}
/** The fileChange row for an `edit()` the kernel reported over the socket; bb renders the diff from the texts. */
export function bbFileChange(
  key: DeltaItemKey,
  path: string,
  oldText: string,
  newText: string,
  providerTurnId: string,
): ThreadDelta[] {
  const item: Extract<DeltaItemShape, { type: "fileChange" }> = {
    type: "fileChange",
    changes: [{ path, kind: "update", oldText, newText }],
  };
  return [
    { kind: "item.open", key, item, providerTurnId },
    { kind: "item.close", key, item, status: "completed", providerTurnId },
  ];
}
/** Drops the `details.diffs` of a closing cell that the socket already reported (`edits` counts them per `${callId}\n${path}`) and forgets the cell. */
export function dropReportedDiffs(events: PrimeEvent[], edits: Map<string, number>): PrimeEvent[] {
  return events.map((e) => {
    if (e.type !== "tool.close") return e;
    const prefix = `${e.callId}\n`;
    const diffs = e.diffs?.filter((d) => {
      const n = edits.get(prefix + d.path) ?? 0;
      if (n) edits.set(prefix + d.path, n - 1);
      return !n;
    });
    for (const key of edits.keys()) if (key.startsWith(prefix)) edits.delete(key);
    return diffs ? { ...e, diffs } : e;
  });
}
export function bbToolClose(
  key: DeltaItemKey,
  tool: string,
  args: Record<string, unknown>,
  result: BbResult,
  providerTurnId: string | undefined,
  presentation?: ThreadEventItemPresentation,
): ThreadDelta {
  return {
    kind: "item.close",
    key,
    item: {
      type: "tool",
      server: "bb",
      tool,
      args,
      result: result.content,
      ...(result.isError ? { error: result.content } : {}),
    },
    status: result.isError ? "failed" : "completed",
    resultText: result.content,
    presentation: presentation ?? toolPresentation(tool, "bb")!,
    ...(providerTurnId ? { providerTurnId } : {}),
  };
}
