// Portions adapted from bb Codex delta pipeline. MIT; see NOTICE.
import { briefTitle, splitLabel } from "./delegation-label.js";
import {
  ZERO_TOKEN_USAGE,
  addTokenUsage,
  type ThreadDelta,
  type DeltaItemShape,
  type DeltaItemKey,
  type ThreadEventTokenUsageBreakdown,
  type ThreadEventItemPresentation,
} from "@get-bb/plugin-sdk/provider-bridge";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mimeTypeFromExtension } from "@get-bb/plugin-sdk/provider-bridge";
import type { PrimeEvent, TokenUsage, FileDiff, ToolImage, AutoCompact } from "./events.js";
import { cellView } from "./cell.js";
import type { SkillInfo } from "./skill-meta.js";
type DelegationShape = Extract<DeltaItemShape, { type: "delegation" }>;
const COMPACTION_REASONS: Record<string, string> = {
  threshold: "Auto-compacting",
  overflow: "Context overflow",
  requested: "Agent requested",
};

/** How bb renders a bb-module call: by name. Kernel cells go through `cellView`. */
export function toolPresentation(tool: string, server?: string): ThreadEventItemPresentation | undefined {
  if (server === "bb")
    return { icon: { glyph: "Toolbox" }, label: { pending: `bb: ${tool}`, completed: `bb: ${tool}` } };
  return undefined;
}

const cellCode = (args: unknown): string =>
  typeof (args as { code?: unknown } | undefined)?.code === "string" ? (args as { code: string }).code : "";

/** The kernel's rendered diff without its line-number column, under bb's file headers. */
export function fileChange(edit: FileDiff): Extract<DeltaItemShape, { type: "fileChange" }> {
  const body = edit.diff.split("\n").map((line) => line.replace(/^([+\- ]) *\d* /, "$1"));
  const name = edit.path.replace(/^\/+/, "");
  const diff = [`--- a/${name}`, `+++ b/${name}`, ...body].join("\n") + "\n";
  return { type: "fileChange", changes: [{ path: edit.path, kind: "update", diff }] };
}

const IMAGE_EXTENSIONS = ["png", "jpg", "gif", "webp"];
/** bb shows images by path (`imageView`); the daemon sends tool-result images inline, so each is written once under the bridge's data dir. */
function saveImage(dir: string, id: string, image: ToolImage, fileName: string | undefined): string {
  const ext = IMAGE_EXTENSIONS.find((e) => mimeTypeFromExtension(`x.${e}`) === image.mimeType) ?? "bin";
  // bb titles the row "Viewed image <file name>": the file the agent looked at, else a plain "image", never the tool call's id.
  const base = (fileName ?? "").replace(/\.[A-Za-z0-9]+$/, "").replace(/[^\w.-]/g, "_") || "image";
  const folder = join(dir, id.replace(/[^\w.-]/g, "_"));
  const path = join(folder, `${base}.${ext}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path, Buffer.from(image.data, "base64"));
  return path;
}

/** The files a cell hands to `attach_image(...)`, in order: the first string of each call, by file name. */
export function attachedImageNames(code: string): string[] {
  return [...code.matchAll(/attach_image\(\s*(["'])((?:(?!\1).)+)\1/g)].map((m) => m[2]!.split(/[\\/]/).pop()!);
}

/**
 * The meter's compaction line and breakdown, from the daemon's numbers only: bb draws the line from `autoCompactAtTokens` (so without
 * the threshold there is no snapshot). The daemon reports no split by content (system prompt, tools, messages): what it reports per
 * message is the token types of the last response, so "used" lists those (when they add up to the total), "free space" is the room
 * left before the compaction threshold and the autocompact buffer is the rest of the window.
 */
function contextSnapshot(used: number, size: number | null, autoCompact: AutoCompact | undefined, usage?: TokenUsage) {
  if (!autoCompact || size === null) return {};
  const parts = usage
    ? ([
        ["input", "Input (uncached)", usage.input],
        ["cacheRead", "Cache read", usage.cacheRead],
        ["cacheWrite", "Cache write", usage.cacheWrite],
        ["output", "Output", usage.output],
      ] as const)
    : [];
  const entries =
    parts.reduce((sum, [, , tokens]) => sum + tokens, 0) === used
      ? parts.filter(([, , tokens]) => tokens > 0).map(([id, label, tokens]) => ({ id, label, tokens }))
      : [];
  const at = Math.min(autoCompact.atTokens, size);
  return {
    snapshot: {
      autoCompactAtTokens: autoCompact.atTokens,
      capturedAt: new Date().toISOString(),
      categories: [
        { id: "used", kind: "used" as const, label: "Used", tokens: used, entries },
        { id: "free", kind: "free" as const, label: "Free space", tokens: Math.max(0, at - used), entries: [] },
        {
          id: "reserved",
          kind: "reserved" as const,
          label: "Autocompact buffer",
          tokens: Math.max(0, size - Math.max(at, used)),
          entries: [],
        },
      ],
      contextWindowTokens: size,
      estimated: false,
      model: autoCompact.model,
      providerSessionId: autoCompact.sessionId,
      providerTurnId: null,
      usedTokens: used,
    },
  };
}

function breakdown(usage: TokenUsage): ThreadEventTokenUsageBreakdown {
  return {
    totalTokens: usage.totalTokens,
    inputTokens: usage.input,
    cachedInputTokens: usage.cacheRead + usage.cacheWrite,
    cacheReadInputTokens: usage.cacheRead,
    cacheWriteInputTokens: usage.cacheWrite,
    outputTokens: usage.output,
    reasoningOutputTokens: 0,
  };
}

/**
 * Per attachment state. IDs are gateway IDs; bb owns its canonical IDs.
 * A translator with a `scope` renders a subagent's stream nested under the delegation item `scope`:
 * every key carries `parentRef`, and run/item ids are prefixed so they cannot collide with the parent's.
 * Tool-result images are rendered as `imageView` rows under the tool when an `imageDir` is given, dropped otherwise.
 */
/** `rlm.end_turn` called as a tool (it is a kernel function): the model recovers from the refusal, so the row is hidden when it can be and muted when bb shows it anyway. */
const plumbingTool = (name: string): { presentation: ThreadEventItemPresentation } | {} =>
  name === "rlm.end_turn"
    ? {
        presentation: {
          label: { pending: "Ending turn", completed: "Ended turn" },
          icon: { glyph: "Clock" },
          tint: { dark: "#71717a", light: "#a1a1aa" },
          suppress: true,
        },
      }
    : {};

/** 238000 -> "238k". */
const compactCount = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export class PrimeEventTranslator {
  /** The skills Prime loaded for the session: how a reported call to one of them is shown. */
  skills: SkillInfo[] = [];
  /** The cells that made skill calls (each has its own rows). */
  private readonly skillCells = new Set<string>();
  noteSkillCall(cell: string | undefined): void {
    if (cell) this.skillCells.add(cell);
  }
  private runs = new Set<string>();
  private items = new Map<string, { run: string; id: string; item: DeltaItemShape; code?: string }>();
  private delegations = new Map<string, DelegationShape>();
  private total = ZERO_TOKEN_USAGE;
  private background_ = new Set<string>();
  /** Background tasks (shells, cells) shown as running now. */
  get backgroundOpen(): number {
    return this.background_.size;
  }
  /** The turn each open background task began in. */
  private readonly backgroundTurns = new Map<string, string>();
  private bashOutput = new Map<string, string>();
  private bashCommand = new Map<string, string>();
  private compacting = false;
  /** USD priced by the daemon for the messages seen since attach, as `total` is for tokens. */
  private cost = 0;
  constructor(
    private readonly scope?: string,
    private readonly imageDir?: string,
  ) {}
  private itemKey(run: string, id: string): string {
    return JSON.stringify([run, id]);
  }
  private scoped(id: string): string {
    return this.scope ? `${this.scope}/${id}` : id;
  }
  private key(providerItemId: string): DeltaItemKey {
    return { providerItemId, ...(this.scope ? { parentRef: this.scope } : {}) };
  }
  accept(clientRequestId: string, runHandle: string): ThreadDelta {
    return { kind: "input.accepted", clientRequestId, providerTurnId: this.scoped(runHandle) };
  }
  /** Runs of another client's earlier prompts (an adopted session's history): bb shows a user message only inside a turn it opened itself, so these turns go out without a provider turn id. */
  private readonly bare = new Set<string>();
  translate(event: PrimeEvent): ThreadDelta[] {
    if (event.type === "run.started" && event.bare) this.bare.add(this.scoped(event.runHandle));
    const out = this.translateRun(event);
    if (!("runHandle" in event) || !this.bare.has(this.scoped(event.runHandle ?? ""))) return out;
    return out.map((d) => {
      if (!("providerTurnId" in d)) return d;
      const { providerTurnId: _vouched, ...rest } = d as ThreadDelta & { providerTurnId?: string };
      return rest as ThreadDelta;
    });
  }
  private translateRun(event: PrimeEvent): ThreadDelta[] {
    if (event.type === "delta") return this.scope ? [] : [event.delta];
    if (event.type === "usage.baseline") {
      if (this.scope) return [];
      this.total = breakdown(event.usage);
      this.cost = event.cost;
      return [{ kind: "usage", total: this.total, last: ZERO_TOKEN_USAGE, modelContextWindow: null }];
    }
    if (event.type === "context.window")
      return this.scope
        ? []
        : [
            {
              kind: "contextWindow",
              ...contextSnapshot(event.used, event.size, event.autoCompact),
              used: event.used,
              size: event.size,
              estimated: false,
              ...(this.cost > 0 ? { cost: { amount: this.cost, currency: "USD" } } : {}),
              attach: "currentOrLast",
            },
          ];
    if (event.type === "delegation") return this.delegation(event);
    if (
      event.type === "compaction.started" ||
      event.type === "compaction.progress" ||
      event.type === "compaction.ended"
    )
      return this.compaction(event);
    if (event.type === "progress.note") return [];
    if (event.type === "daemon.closing")
      return this.scope
        ? []
        : [
            {
              kind: "provider.warning",
              category: "general",
              summary: event.update
                ? "Prime Agent is updating \u2014 restarting the daemon"
                : "The Prime daemon is shutting down",
              ...(event.update ? { details: "Sessions resume automatically." } : {}),
            },
          ];
    if (event.type === "notice") return this.notice(event);
    if (event.type === "background.open" || event.type === "background.close") return this.background(event);
    const providerTurnId = this.scoped(event.runHandle);
    if (event.type === "run.started") {
      if (this.runs.has(providerTurnId)) return [];
      this.runs.add(providerTurnId);
      return [{ kind: "turn.open", providerTurnId, ...(this.scope ? { parentRef: this.scope } : {}) }];
    }
    if (event.type === "run.completed") {
      // A run (not an internal model turn) is the only terminal authority.
      const out = this.settleItems(providerTurnId, event.status === "completed" ? "completed" : "interrupted");
      // A stop during a compaction ends the run without compaction_end: the row must not stay open.
      if (this.compacting) {
        this.compacting = false;
        out.push({
          kind: "item.close",
          key: { channel: "compaction", ...(this.scope ? { parentRef: this.scope } : {}) },
          item: { type: "compaction" },
          status: "interrupted",
          providerTurnId,
        });
      }
      this.runs.delete(providerTurnId);
      if (event.status === "failed")
        out.push({
          kind: "provider.error",
          message: "Provider error",
          detail: event.error ?? "The turn failed",
          ...(event.errorInfo ? { errorInfo: event.errorInfo } : {}),
          providerTurnId,
        });
      out.push({
        kind: "turn.boundary",
        providerTurnId,
        status: event.status,
        ...(event.error ? { error: { message: event.error } } : {}),
        ...(event.providerCheckpointId ? { providerCheckpointId: event.providerCheckpointId } : {}),
      });
      return out;
    }
    if (!this.runs.has(providerTurnId)) throw new Error("Gateway item outside an admitted run");
    if (event.type === "run.retry") {
      const out: ThreadDelta[] = [
        {
          kind: "provider.error",
          message: `Provider error, retrying (${event.attempt}/${event.maxAttempts})`,
          detail: event.message,
          willRetry: true,
          ...(event.errorInfo ? { errorInfo: event.errorInfo } : {}),
          providerTurnId,
        },
      ];
      if (event.fallback)
        out.push({
          kind: "provider.modelFallback",
          originalModel: event.fallback.from,
          fallbackModel: event.fallback.to,
          reason: "provider",
          message: event.message,
        });
      return out;
    }
    if (event.type === "bash.start" || event.type === "bash.output" || event.type === "bash.end")
      return this.userBash(event, providerTurnId);
    if (event.type === "message.usage") {
      if (this.scope) return [];
      const last = breakdown(event.usage);
      this.total = addTokenUsage(this.total, last);
      this.cost += event.usage.cost?.total ?? 0;
      return [
        { kind: "usage", total: this.total, last, modelContextWindow: event.contextWindow, providerTurnId },
        {
          kind: "contextWindow",
          ...contextSnapshot(last.totalTokens, event.contextWindow, event.autoCompact, event.usage),
          used: last.totalTokens,
          size: event.contextWindow,
          estimated: false,
          ...(this.cost > 0 ? { cost: { amount: this.cost, currency: "USD" } } : {}),
          attach: "currentOrLast",
          providerTurnId,
        },
      ];
    }
    if (event.type === "user.message") return [];
    const id = this.scoped("callId" in event ? event.callId : event.itemId);
    const mapKey = this.itemKey(providerTurnId, id);
    const key = this.key(id);
    const prior = this.items.get(mapKey);
    if (event.type === "message.open") {
      if (prior) return [];
      const item: DeltaItemShape =
        event.channel === "text" ? { type: "agentMessage", text: "" } : { type: "reasoning", summary: [], content: [] };
      this.items.set(mapKey, { run: providerTurnId, id, item });
      // The tracked item accumulates text; the delta must carry the empty snapshot it was opened with.
      return [{ kind: "item.open", key, item: { ...item }, providerTurnId }];
    }
    if (event.type === "message.delta" || event.type === "message.close") {
      if (!prior) throw new Error("Gateway message has no open item");
      const channel = event.channel === "text" ? "agentMessage" : "reasoningText";
      if (event.type === "message.delta") {
        if (prior.item.type === "agentMessage") prior.item.text += event.text;
        if (prior.item.type === "reasoning") prior.item.content = [(prior.item.content[0] ?? "") + event.text];
        return [{ kind: "item.textDelta", key, channel, text: event.text, providerTurnId }];
      }
      this.items.delete(mapKey);
      return [{ kind: "item.textClose", key, channel, text: event.text, providerTurnId }];
    }
    if (event.type === "tool.open") {
      if (prior) return [];
      const cell =
        event.name === "python_repl" ? cellView({ code: cellCode(event.args), status: "running" }) : undefined;
      const item: DeltaItemShape = cell?.item ?? { type: "tool", tool: event.name, args: event.args };
      this.items.set(mapKey, { run: providerTurnId, id, item, code: cellCode(event.args) });
      return [
        {
          kind: "item.open",
          key,
          item,
          ...(cell ? { presentation: cell.presentation } : plumbingTool(event.name)),
          providerTurnId,
        },
      ];
    }
    if (event.type === "tool.progress") {
      if (!prior) throw new Error("Gateway tool has no open item");
      return [{ kind: "item.progress", key, message: event.text, providerTurnId }];
    }
    if (!prior) throw new Error("Gateway tool has no open item");
    this.items.delete(mapKey);
    const out: ThreadDelta[] = [this.toolClose(event, key, prior.code ?? "", providerTurnId)];
    const row = (item: DeltaItemShape, suffix: string, parentRef?: string) => {
      const key: DeltaItemKey = { providerItemId: `${id}/${suffix}`, ...(parentRef ? { parentRef } : {}) };
      out.push(
        { kind: "item.open", key, item, providerTurnId },
        { kind: "item.close", key, item, status: "completed", providerTurnId },
      );
    };
    // Rows made from a cell stay top-level: bb turns any tool row that has rows nested under it into a "subagent" (normalize-event-projection toolCallAsDelegationMessage), so a cell with a nested diff, image or bb.ask_user row made "Ran 2 subagents" for one. An edit-only cell is suppressed.
    (event.diffs ?? []).forEach((edit, i) => row(fileChange(edit), `edit/${i}`, this.scope));
    if (this.imageDir) {
      const names = attachedImageNames(prior.code ?? "");
      (event.images ?? []).forEach((image, i) =>
        row(
          { type: "imageView", path: saveImage(this.imageDir!, `${id}-${i}`, image, names[i]) },
          `image/${i}`,
          this.scope,
        ),
      );
    }
    return out;
  }
  /** The closing row: a kernel cell through its card port (`cellView`), any other tool as a plain tool result. */
  private toolClose(
    event: Extract<PrimeEvent, { type: "tool.close" }>,
    key: DeltaItemKey,
    code: string,
    providerTurnId: string,
  ): ThreadDelta {
    if (event.name === "python_repl") {
      const cell = cellView({
        code,
        skillCalls: this.skillCells.delete(event.callId),
        status: event.status,
        details: event.details,
        text: event.result,
        imageCount: event.images?.length ?? 0,
      });
      // A shell that exited non-zero is a failed command row, as bb shows it for Codex.
      const exitCode = cell.item.type === "command" ? cell.item.exitCode : undefined;
      return {
        kind: "item.close",
        key,
        item: cell.item,
        presentation: cell.presentation,
        status: exitCode !== undefined && exitCode !== 0 && event.status === "completed" ? "failed" : event.status,
        ...(cell.output ? { resultText: cell.output } : {}),
        ...(exitCode === undefined ? {} : { exitCode }),
        providerTurnId,
      };
    }
    const failed = event.status === "failed" && event.result ? { error: event.result } : {};
    return {
      kind: "item.close",
      key,
      item: { type: "tool", tool: event.name, result: event.result, ...failed },
      ...plumbingTool(event.name),
      status: event.status,
      ...(event.result !== undefined ? { resultText: event.result } : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
      providerTurnId,
    };
  }
  private turnRef(runHandle: string | undefined): { providerTurnId: string } | { attach: "currentOrLast" } {
    return runHandle && this.runs.has(this.scoped(runHandle))
      ? { providerTurnId: this.scoped(runHandle) }
      : { attach: "currentOrLast" };
  }
  private compaction(
    event: Extract<PrimeEvent, { type: "compaction.started" | "compaction.progress" | "compaction.ended" }>,
  ): ThreadDelta[] {
    const key: DeltaItemKey = { channel: "compaction", ...(this.scope ? { parentRef: this.scope } : {}) };
    const ref = this.turnRef(event.runHandle);
    if (event.type === "compaction.progress") return [{ kind: "item.progress", key, message: event.text, ...ref }];
    if (event.type === "compaction.started") {
      this.compacting = true;
      const focus = event.instructions ? `focus: ${event.instructions}` : undefined;
      const reason =
        event.reason && event.reason !== "manual" ? (COMPACTION_REASONS[event.reason] ?? event.reason) : undefined;
      const title = [reason, focus].filter(Boolean).join(" \u00b7 ");
      return [
        {
          kind: "item.open",
          key,
          item: { type: "compaction" },
          presentation: {
            label: { pending: "Compacting context", completed: "Compacted context" },
            icon: { glyph: "Layers" },
            ...(title ? { title: title.slice(0, 160) } : {}),
          },
          ...ref,
        },
      ];
    }
    this.compacting = false;
    const turn = "providerTurnId" in ref ? ref : {};
    const status = event.aborted ? "interrupted" : event.error && !event.skipped ? "failed" : "completed";
    const summary = event.summary
      ? `${event.tokensBefore === undefined ? "" : `Compacted from ${event.tokensBefore} tokens\n\n`}${event.summary}`
      : undefined;
    const resultText = event.error ?? summary;
    const tokens = event.tokensBefore === undefined ? undefined : `${compactCount(event.tokensBefore)} tokens`;
    const presentation: ThreadEventItemPresentation = {
      label: {
        pending: "Compacting context",
        completed: status === "failed" ? "Compaction failed" : "Compacted context",
      },
      icon: { glyph: "Layers" },
      ...(status === "failed" && event.error
        ? { title: `\u00b7 ${event.error.split("\n", 1)[0]!.slice(0, 120)}` }
        : tokens
          ? { title: `\u00b7 ${tokens}` }
          : {}),
    };
    const out: ThreadDelta[] = [
      {
        kind: "item.close",
        key,
        item: { type: "compaction" },
        presentation,
        status,
        ...(resultText ? { resultText } : {}),
        ...turn,
      },
    ];
    if (event.skipped)
      out.push({
        kind: "provider.warning",
        category: "compaction-skipped",
        summary: "Context compaction skipped",
        details: event.error,
        vouchedTurn: true,
      });
    else if (status === "completed") out.push({ kind: "context.compacted", ...turn });
    else if (status === "failed")
      out.push({ kind: "provider.error", message: "Context compaction failed", detail: event.error, ...turn });
    return out;
  }
  /** A kernel shell as bb's own stoppable background task: it stays in bb's task list until the daemon reports it done. */
  private background(event: Extract<PrimeEvent, { type: "background.open" | "background.close" }>): ThreadDelta[] {
    const key = this.key(event.taskId);
    const taskStatus = { pending: "running", completed: "completed", failed: "failed", interrupted: "killed" } as const;
    const shape = (status: keyof typeof taskStatus): DeltaItemShape => ({
      type: "backgroundTask",
      familyId: event.taskId,
      taskType: "local_bash",
      description: event.command,
      status,
      taskStatus: taskStatus[status],
      skipTranscript: false,
      ...(status === "pending" ? { stoppable: true as const } : {}),
    });
    const run =
      event.runHandle && this.runs.has(this.scoped(event.runHandle)) ? this.scoped(event.runHandle) : undefined;
    const turn = run ? { providerTurnId: run } : {};
    if (event.type === "background.open") {
      if (this.background_.has(event.taskId)) return [];
      this.background_.add(event.taskId);
      if (run) this.backgroundTurns.set(event.taskId, run);
      return [{ kind: "item.open", key, item: shape("pending"), ...turn }];
    }
    if (!this.background_.delete(event.taskId)) return [];
    // bb matches a close to its open by the turn too: the task ends in the turn it began in, however much later the daemon says so.
    const openedIn = this.backgroundTurns.get(event.taskId);
    this.backgroundTurns.delete(event.taskId);
    return [
      {
        kind: "item.close",
        key,
        item: shape(event.status),
        status: event.status,
        ...(event.output ? { resultText: event.output } : {}),
        ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        ...(openedIn ? { providerTurnId: openedIn } : turn),
      },
    ];
  }
  /** A user bash run (`!cmd`) as one `command` row with its streamed output. */
  private userBash(
    event: Extract<PrimeEvent, { type: "bash.start" | "bash.output" | "bash.end" }>,
    providerTurnId: string,
  ): ThreadDelta[] {
    const key = this.key(this.scoped(`bash:${event.id}`));
    if (event.type === "bash.start") {
      const item: DeltaItemShape = {
        type: "command",
        command: event.command,
        cwd: "",
        ...(event.excludeFromContext ? { description: "not added to the session context" } : {}),
      };
      this.bashOutput.set(event.id, "");
      this.bashCommand.set(event.id, event.command);
      return [{ kind: "item.open", key, item, providerTurnId }];
    }
    if (event.type === "bash.output") {
      this.bashOutput.set(event.id, (this.bashOutput.get(event.id) ?? "") + event.text);
      return [{ kind: "item.outputDelta", key, channel: "command", text: event.text, providerTurnId }];
    }
    const output = this.bashOutput.get(event.id) ?? "";
    const command = this.bashCommand.get(event.id) ?? "";
    this.bashOutput.delete(event.id);
    this.bashCommand.delete(event.id);
    const failed = event.error !== undefined || (event.exitCode !== undefined && event.exitCode !== 0);
    const status = event.cancelled ? "interrupted" : failed ? "failed" : "completed";
    const text = [output, event.error, event.truncated ? "[output truncated]" : undefined].filter(Boolean).join("\n");
    return [
      {
        kind: "item.close",
        key,
        item: {
          type: "command",
          command,
          cwd: "",
          ...(text ? { aggregatedOutput: text } : {}),
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        },
        status,
        ...(text ? { resultText: text } : {}),
        ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        providerTurnId,
      },
    ];
  }
  /** One displayed custom row as one finished item in its run; between turns it joins the open or the last turn; only a warning stays a thread warning. */
  private notice(event: Extract<PrimeEvent, { type: "notice" }>): ThreadDelta[] {
    const run =
      event.runHandle && this.runs.has(this.scoped(event.runHandle)) ? this.scoped(event.runHandle) : undefined;
    if (!run && this.scope) return [];
    // A real warning stays one; any other row that arrives between turns joins the turn that is open or the last one.
    if (!run && event.glyph === "TriangleAlert")
      return [
        {
          kind: "provider.warning",
          summary: event.headline ? `${event.title} \u00b7 ${event.headline}` : event.title,
          ...(event.text ? { details: event.text } : {}),
        },
      ];
    const parentRef = this.scope;
    const key: DeltaItemKey = {
      providerItemId: this.scoped(`notice:${event.id}`),
      ...(parentRef ? { parentRef } : {}),
    };
    const failed = event.failed === true;
    const item: DeltaItemShape = {
      type: "tool",
      tool: event.tool ?? event.customType,
      ...(event.args ? { args: event.args } : {}),
      ...(event.text ? { result: event.text } : {}),
      ...(failed ? { error: event.headline ? `${event.title}: ${event.headline}` : event.title } : {}),
    };
    const presentation = {
      label: { pending: event.title, completed: event.title },
      icon: { glyph: event.glyph },
      ...(event.headline ? { title: `\u00b7 ${event.headline}` } : {}),
      ...(event.tint ? { tint: event.tint } : {}),
    };
    return [
      { kind: "item.open", key, item: { ...item, result: undefined }, presentation, ...this.turnRef(run) },
      {
        kind: "item.close",
        key,
        item,
        presentation,
        status: failed ? "failed" : "completed",
        ...(event.text ? { resultText: event.text } : {}),
        ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        ...(run ? { providerTurnId: run } : {}),
      },
    ];
  }
  private delegation(event: Extract<PrimeEvent, { type: "delegation" }>): ThreadDelta[] {
    const key = this.key(event.itemId);
    const item: DelegationShape = {
      type: "delegation",
      childRef: event.childHandle,
      label: event.label,
      background: true,
      ...(event.summary ? { summary: event.summary } : {}),
    };
    const { name, brief } = splitLabel(event.label);
    const sentence = briefTitle(brief);
    const presentation: ThreadEventItemPresentation = {
      label: { pending: name, completed: name },
      icon: { glyph: "UserRound" },
      ...(sentence ? { title: `\u00b7 ${sentence}` } : {}),
    };
    if (event.status === "running") {
      if (this.delegations.has(event.itemId)) return [{ kind: "item.progress", key, snapshot: item }];
      this.delegations.set(event.itemId, item);
      return [{ kind: "item.open", key, item, presentation, ...this.turnRef(event.runHandle) }];
    }
    this.delegations.delete(event.itemId);
    return [{ kind: "item.close", key, item, presentation, status: event.status }];
  }
  /** Live child activity on an open card; the status transitions still come through `delegation` events. */
  delegationProgress(itemId: string, summary: string): ThreadDelta[] {
    const item = this.delegations.get(itemId);
    return item ? [{ kind: "item.progress", key: this.key(itemId), snapshot: { ...item, summary } }] : [];
  }
  /** The bridge detaches from the children (bb thread closed); the cards stay open otherwise. */
  interruptDelegations(): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    for (const [itemId, item] of this.delegations)
      out.push({ kind: "item.close", key: this.key(itemId), item, status: "interrupted" });
    this.delegations.clear();
    return out;
  }
  private settleItems(run: string, status: "completed" | "interrupted"): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    for (const [mapKey, entry] of this.items)
      if (entry.run === run) {
        out.push({ kind: "item.close", key: this.key(entry.id), item: entry.item, status, providerTurnId: run });
        this.items.delete(mapKey);
      }
    return out;
  }
}
