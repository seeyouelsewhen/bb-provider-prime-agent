// What the kernel's `bb` module can do in one bb thread: call bb's tools, ask the user, show a plan, stream output and edits. The same
// handlers serve a top-level thread and a subagent's thread; the thread's own state reaches them through `ToolHost`.
import type { DynamicTool, ThreadDelta, ThreadEventItemPresentation } from "@get-bb/plugin-sdk/provider-bridge";
import type { DaemonEventAdapter } from "./daemon-events.js";
import type { PrimeEvent } from "../events.js";
import type { SkillInfo } from "../skill-meta.js";
import { skillOf, skillResultText, skillRowOf } from "../skill-calls.js";
import {
  answerText,
  bbFileChange,
  bbToolClose,
  bbToolOpen,
  formAnswers,
  text,
  userForm,
  userQuestion,
  type BbHandlers,
  type BbResult,
} from "./bb-socket.js";

export interface ToolHost {
  thread: string;
  providerThreadId: string;
  adapter: DaemonEventAdapter;
  /** Edits the kernel reported, so the event path does not show them a second time. */
  edits: Map<string, number>;
  /** bb tool calls in flight for this thread. */
  bbCalls: number;
  /** Deltas for the thread, in order with the thread's own events. */
  push(task: () => ThreadDelta[]): void;
  /** Events for the thread's translator, as if the daemon had sent them. */
  emit(events: PrimeEvent[]): void;
  /** The skills Prime loaded for this thread's session. */
  skills(): SkillInfo[] | Promise<SkillInfo[]>;
  /** The last bb call of the thread ended: a turn held open for it may end now. */
  callsEnded?(): void;
  /** The cell that made a skill call, so a cell with nothing else to show is hidden. */
  skillCalled(cell: string | undefined): void;
}
/** `ask` puts a question to the user; it is absent where the thread is not the user's (a subagent asks its parent). */
export const SUBAGENT_ASK_ERROR =
  "A subagent cannot ask the user: send your question to your parent with agent_message.send(...) and wait for its reply.";

export function bbHandlers(
  host: ToolHost,
  tools: DynamicTool[],
  io: {
    forward: (call: { toolName: string; arguments: Record<string, unknown> }) => Promise<BbResult>;
    ask?: (payload: ReturnType<typeof userQuestion>) => Promise<unknown>;
  },
): BbHandlers {
  const presentations = new Map<string, ThreadEventItemPresentation>(
    tools.flatMap((t) => (t.presentation ? [[t.name, t.presentation] as const] : [])),
  );
  let plans = 0,
    calls = 0,
    output = { cell: "", text: "" },
    lastRun: string | undefined;
  const currentRun = () => (lastRun = host.adapter.activeRun ?? lastRun);
  const bbTool = async (
    tool: string,
    args: Record<string, unknown>,
    run: () => Promise<BbResult>,
  ): Promise<BbResult> => {
    // Top-level, not nested under the cell: bb counts a tool row with rows under it as a subagent.
    const key = { providerItemId: `bb:${++calls}` },
      turn = host.adapter.activeRun;
    host.push(() => [bbToolOpen(key, tool, args, turn, presentations.get(tool))]);
    host.bbCalls++;
    const result = await run()
      .catch((error: Error): BbResult => ({ content: error.message, isError: true }))
      .finally(() => {
        if (!--host.bbCalls) host.callsEnded?.();
      });
    host.push(() => [bbToolClose(key, tool, args, result, turn, presentations.get(tool))]);
    return result;
  };
  return {
    tools,
    call: (toolName, args) => bbTool(toolName, args, () => io.forward({ toolName, arguments: args })),
    askUser: async (question, options, allowFreeText) => {
      const ask = io.ask;
      if (!ask) throw new Error(SUBAGENT_ASK_ERROR);
      // A question that outlives the kernel's wait budget parks its cell; the answer is what lets that cell finish.
      const cell = host.adapter.openCell;
      const answer = await bbTool("AskUserQuestion", { question, ...(options ? { options } : {}) }, async () => ({
        content: answerText((await ask(userQuestion(question, options, allowFreeText))) as never),
      })).then(text);
      host.emit(host.adapter.cellFinished(cell));
      return answer;
    },
    askForm: async (questions) => {
      const ask = io.ask;
      if (!ask) throw new Error(SUBAGENT_ASK_ERROR);
      const cell = host.adapter.openCell;
      const answers = await bbTool("AskUserQuestion", { questions: questions.map((q) => q.prompt) }, async () => ({
        content: JSON.stringify(formAnswers((await ask(userForm(questions))) as never, questions)),
      })).then(text);
      host.emit(host.adapter.cellFinished(cell));
      return JSON.parse(answers) as Record<string, string | string[]>;
    },
    plan: (steps) => {
      const providerTurnId = currentRun(),
        key = { providerItemId: `plan:${++plans}` },
        item = { type: "planSteps", steps } as const;
      host.push(() => [
        { kind: "item.open", key, item, ...(providerTurnId ? { providerTurnId } : {}) },
        { kind: "item.close", key, item, status: "completed", ...(providerTurnId ? { providerTurnId } : {}) },
      ]);
    },
    notify: (message) => {
      const cell = host.adapter.openCell,
        providerTurnId = currentRun();
      if (cell && providerTurnId)
        host.push(() => [
          { kind: "item.progress", key: { providerItemId: cell }, message, flush: true, providerTurnId },
        ]);
    },
    stream: (chunk) => {
      const cell = host.adapter.openCell,
        providerTurnId = currentRun();
      if (!cell || !providerTurnId) return;
      if (output.cell !== cell) output = { cell, text: "" };
      const message = (output.text = (output.text + chunk).slice(-4000));
      host.push(() => [{ kind: "item.progress", key: { providerItemId: cell }, message, providerTurnId }]);
    },
    // Only a module under the skill's own directory is instrumented (the kernel checks): a skill named like a stdlib module must not get that module's calls shown.
    skills: async () =>
      Object.fromEntries(
        (await host.skills()).flatMap((s) =>
          s.builtin || !s.dir ? [] : [[s.name.replace(/-/g, "_"), s.dir] as const],
        ),
      ),
    skillCall: async (event) => {
      if (event.phase === "start") host.skillCalled(host.adapter.openCell);
      const key = { providerItemId: `skill:${event.id}` },
        turn = currentRun();
      const { item, presentation } = skillRowOf(skillOf(await host.skills(), event.skill), event);
      if (event.phase === "start") {
        host.push(() => [{ kind: "item.open", key, item, presentation, ...(turn ? { providerTurnId: turn } : {}) }]);
        return;
      }
      const text = skillResultText(event);
      host.push(() => [
        {
          kind: "item.close",
          key,
          item:
            item.type === "tool"
              ? { ...item, ...(text === undefined ? {} : event.error ? { error: text } : { result: text }) }
              : item,
          status: event.error ? "failed" : "completed",
          presentation,
          ...(text === undefined ? {} : { resultText: text }),
          ...(turn ? { providerTurnId: turn } : {}),
        },
      ]);
    },
    // An edit lands top-level in its turn's last known run: bb counts a row with nested rows as a subagent.
    diff: (path, oldText, newText) => {
      const cell = host.adapter.openCell,
        turn = currentRun();
      if (!turn) return;
      if (cell) {
        const key = `${cell}\n${path}`;
        host.edits.set(key, (host.edits.get(key) ?? 0) + 1);
      }
      host.push(() => bbFileChange({ providerItemId: `bb:${++calls}` }, path, oldText, newText, turn));
    },
  };
}
