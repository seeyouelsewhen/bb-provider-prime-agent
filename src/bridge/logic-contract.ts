/**
 * What a bridge process is made of: a shim that owns the bb binding (stdin and stdout of the provider process, the timers that
 * look for a newer build) and swaps a logic. The logic is everything else; a newer build ships a newer logic, which the shim
 * imports and puts in place while the process, and so the thread bindings bb made to it, stay.
 *
 * The contract between the two changes only when the shim must change; `LOGIC_CONTRACT` says which one a logic speaks.
 */
export const LOGIC_CONTRACT = 1;

/** A request bb sent: what a logic needs to attach the same thread again. Plain JSON. */
export interface Attachment {
  method: string;
  params: unknown;
}

/** What one logic hands to the next. Plain JSON: a newer build never sees an older build's objects. */
export interface LogicState {
  /** The `initialize` and `skills/configure` requests bb sent this process, in order. */
  setup: Attachment[];
  /** One thread/resume per bb thread attached here. */
  threads: Attachment[];
}

export interface StartContext {
  pluginId: string;
  dataDir: string;
  tempDir: string;
  /** Started by the shim in place of an older logic: its threads are re-attached, not marked detached. */
  handover?: boolean;
}

export interface BridgeLogic {
  /** One line bb sent. */
  handleLine(line: string): void;
  start(context: StartContext): void;
  /** Nothing is mid-flight: no run, request, tool call or interaction. The only moment state can move. */
  idle(): boolean;
  state(): LogicState;
  /** Attach again what the previous logic had attached, as bb's own thread/resume would. */
  restore(state: LogicState): Promise<void>;
  /**
   * Optional, for a shim that moves threads one at a time: the bb threads this logic serves and whether each is idle (no run, request,
   * queued echo or held history). A logic without these is swapped whole, when the whole process is idle.
   */
  threads?(): { thread: string; idle: boolean }[];
  /** Let go of one idle thread (detach only) and hand back the requests that attach it again; `undefined` when it is not idle (any more) or not here. */
  takeThread?(thread: string): Promise<Attachment[] | undefined>;
  /** The shim could not move to a newer build: say so in every thread this logic serves. Optional. */
  warnStale?(): void;
  /** Let go of every session (detach only) and of the daemon connection. The process stays. */
  close(): Promise<void>;
}

/** The only thing a logic gets from the shim: the way to bb. */
export interface LogicHost {
  write(line: string): void;
}
export type LogicFactory = (host: LogicHost) => BridgeLogic;

/** A newer build announces itself here. */
export interface CurrentBuild {
  id: string;
  /** Where its bundle is: the shim imports `createLogic` and `LOGIC_CONTRACT` from it. */
  module: string;
}
