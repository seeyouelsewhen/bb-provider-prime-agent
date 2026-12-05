import { PRIME_NATIVE_ROOTS_DECLARATION } from "./src/native-roots.js";
import { RenameBackoff } from "./src/rename-backoff.js";
import { serialPerKey } from "./src/serial.js";
import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { forkWorkerToUnload, isHiddenFork } from "./src/hidden-fork.js";
import {
  factsTag,
  primeAppContract,
  primeHostSignals,
  primePanelContract,
  SESSION_CALLS,
  type SessionCall,
} from "./src/panel-contract.js";
import {
  childThreadMetadata,
  ownsSessionName,
  threadIsGone,
  primeExtensionKinds,
  resumeSessionPath,
} from "./src/state.js";
import { RESUME_SESSION_ENV, SERVICE_TIERS, THINKING_LEVELS } from "./src/bridge/bridge.js";
import { ATTACH_SESSION_ENV, REBIND_MARKER } from "./src/bridge/child-thread.js";
import { primeCli } from "./src/cli.js";
import { childThreadTitle } from "./src/delegation-label.js";
import { mergeRosters } from "./src/roster.js";
import { openThread, type OpenSdk } from "./src/open-thread.js";
import { containingProject, type ProjectFolder } from "./src/project-index.js";
import { SessionThreads } from "./src/session-threads.js";
import { registerUsageSource } from "./src/usage-source.js";

export default function plugin(bb: BbPluginApi): void {
  registerUsageSource(bb);
  bb.providers.register({
    id: "prime",
    displayName: "Prime Agent",
    icon: "./icons/prime-agent.svg",
    models: { scope: "host" },
    composerActions: ["goal"],
    capabilities: {
      fork: "checkpoint",
      reasoningLevels: [...THINKING_LEVELS],
      permissionModes: ["full"],
      supportsNativeUserQuestion: true,
      supportsThreadArchive: true,
      supportsThreadRename: true,
      supportsManualCompaction: true,
      supportsServiceTier: true,
    },
    reasoningLevels: THINKING_LEVELS.map((id) => ({ id, label: id })),
    serviceTiers: SERVICE_TIERS.map((id) => ({ id, label: id })),
    strings: {
      signInHint: "Run `prime-agent` on the machine and type /login to sign in.",
      expiredHint: "A model provider's sign-in expired. Run `prime-agent` on the machine and type /login.",
      installUrl: "https://app.primeintellect.ai/prime-agent/install.sh",
    },
    maintenance: { health: true, usage: true, installation: true },
    extensionKinds: primeExtensionKinds,
    ...PRIME_NATIVE_ROOTS_DECLARATION,
  });
  const host = bb.hosts.experimental_client({ contract: primePanelContract, experimental_signals: primeHostSignals });
  const call = (hostId: string) => ({ hostId, timeoutMs: 30000 });
  /** A bb thread's Prime session and the host it runs on; null while no session is attached. */
  async function resolve(
    threadId: string,
  ): Promise<{ hostId: string; sessionId: string; folder: string | null; hiddenFork: boolean } | null> {
    const [identity] = await bb.sdk.threads.events.list({
      threadId,
      types: ["thread/identity"],
      order: "desc",
      limit: "1",
    });
    const thread = await bb.sdk.threads.get({ threadId });
    if (identity?.type !== "thread/identity" || !thread.environmentId) return null;
    const { hostId, path } = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    return {
      hostId,
      sessionId: identity.data.providerThreadId,
      folder: path ?? null,
      hiddenFork: isHiddenFork(thread),
    };
  }
  async function attached(threadId: string) {
    const target = await resolve(threadId);
    if (!target) throw new Error("No Prime session is attached to this thread yet.");
    return { sessionId: target.sessionId, folder: target.folder, options: call(target.hostId) };
  }
  /** Every session-scoped call is forwarded to the host that runs the thread's session, by session id. */
  const forwarders = Object.fromEntries(
    SESSION_CALLS.map((method) => [
      method,
      async ({ threadId, ...rest }: { threadId: string }) => {
        const { sessionId, options } = await attached(threadId);
        return (host.call as (method: string, input: unknown, options: unknown) => Promise<unknown>)(
          method,
          { sessionId, ...rest },
          options,
        );
      },
    ]),
  ) as unknown as Pick<PluginRpcHandlers<typeof primeAppContract>, SessionCall>;
  /** A folder too broad to be a project: the home directory or the root. */
  const isHomeLike = (cwd: string) => /^\/(Users|home)\/[^/]+\/?$/.test(cwd) || cwd === "/" || cwd === "/root";
  const sessionThreads = new SessionThreads();
  const indexedThreads = new Set<string>();
  /** The Prime sessions of hidden forks (a side chat, a draft rewrite): they belong to the thread they were forked from and are not listed. */
  const hiddenForkSessions = new Map<string, string>();
  /** Remembers which Prime session a bb thread runs, once per thread. */
  async function indexThread(threadId: string): Promise<void> {
    if (indexedThreads.has(threadId)) return;
    const target = await resolve(threadId).catch(() => null);
    if (!target) return;
    indexedThreads.add(threadId);
    sessionThreads.set(target.sessionId, threadId);
    if (target.hiddenFork) hiddenForkSessions.set(target.sessionId, target.hostId);
  }
  let backfill: Promise<void> | undefined;
  /** The bb threads that existed before this server started: read once, then kept current by the thread events. */
  const indexExistingThreads = () =>
    (backfill ??= (async () => {
      for (const archived of [false, true])
        for (let offset = 0; ; offset += 200) {
          const page = await bb.sdk.threads.list({ limit: 200, offset, archived, includeHidden: true });
          await Promise.all(page.filter((t) => t.providerId === "prime").map((t) => indexThread(t.id)));
          if (page.length < 200) break;
        }
    })().catch(() => {
      backfill = undefined;
    }));
  async function readRoster() {
    const hosts = await bb.sdk.hosts.list();
    await indexExistingThreads();
    const results = await Promise.allSettled(
      hosts.map((h) => host.call("roster", null, { hostId: h.id, timeoutMs: 30000 })),
    );
    const merged = mergeRosters(
      hosts.map((h) => h.id),
      results,
    );
    const projects = await loadProjects();
    const sessions = merged.sessions
      .filter((s) => !hiddenForkSessions.has(s.sessionId))
      .map((s) => {
        const hit = containingProject(projects, s.hostId, s.cwd);
        return {
          ...s,
          threadId: sessionThreads.get(s.sessionId),
          project: hit
            ? { id: hit.project.projectId, name: hit.project.name, path: hit.project.path, exact: hit.exact }
            : null,
        };
      });
    return { ...merged, sessions };
  }
  let projectFolders: { at: number; list: Promise<ProjectFolder[]> } | undefined;
  /** The folders of the bb projects on every machine, kept for a minute. */
  function loadProjects(): Promise<ProjectFolder[]> {
    if (projectFolders && Date.now() - projectFolders.at < 60_000) return projectFolders.list;
    const list = bb.sdk.projects.list().then(
      (projects) =>
        projects.flatMap((p) =>
          p.sources.map((s) => ({ projectId: p.id, name: p.name, hostId: s.hostId, path: s.path })),
        ),
      () => [],
    );
    projectFolders = { at: Date.now(), list };
    return list;
  }

  bb.cli.register(
    primeCli({
      sessionStats: async (threadId) => forwarders.sessionStats({ threadId }),
      snapshot: async (threadId) => forwarders.snapshot({ threadId }),
      changed: async (threadId) => {
        bb.rpc.experimental_invalidate([factsTag(threadId)]);
      },
      rebind: async (threadId) => {
        await bb.sdk.threads.send({
          threadId,
          mode: "auto",
          input: [{ type: "text", text: REBIND_MARKER, visibility: "agent-only", mentions: [] }],
        });
      },
    }),
  );
  bb.rpc.register(primeAppContract, {
    ...forwarders,
    roster: readRoster,
    /** Opens a top-level Prime session (the TUI's, say) as a bb thread in the project that has its working folder. */
    /** The bb projects the session's thread could live in on a machine. */
    async bbProjects({ hostId }) {
      return (await loadProjects()).filter((p) => p.hostId === hostId);
    },
    async openInBb({ hostId, sessionId, sessionFile, cwd, title, projectId, addProject, model, reasoningLevel }) {
      return sessionThreads.open(
        sessionId,
        async (threadId) => {
          const thread = await bb.sdk.threads.get({ threadId });
          if (thread.deletedAt) return false;
          if (thread.archivedAt) await bb.sdk.threads.unarchive({ threadId });
          return true;
        },
        async () => {
          const projects = await loadProjects();
          let chosen = projectId ? projects.find((p) => p.projectId === projectId && p.hostId === hostId) : undefined;
          chosen ??= containingProject(projects, hostId, cwd)?.project;
          const { threadId, createdProject } = await openThread(bb.sdk as unknown as OpenSdk, {
            hostId,
            cwd,
            title,
            sessionFile,
            chosen,
            addProject: !!addProject,
            homeLike: isHomeLike(cwd),
            ...(model ? { model } : {}),
            ...(reasoningLevel ? { reasoningLevel } : {}),
          });
          if (createdProject) projectFolders = undefined;
          return threadId;
        },
      );
    },
    async daemonSwitches() {
      const hosts = await bb.sdk.hosts.list();
      const machines = await Promise.all(
        hosts.map((h) =>
          host
            .call("daemonSwitches", null, { hostId: h.id, timeoutMs: 30000 })
            .then((switches) => ({ hostId: h.id, name: h.name, switches }))
            .catch(() => null),
        ),
      );
      return { machines: machines.filter((m) => m !== null) };
    },
    async childThread({ threadId, name }) {
      const children = await bb.sdk.threads.list({ parentThreadId: threadId, limit: 200 });
      const found = children.filter((t) => t.providerId === "prime" && t.title === name);
      return { threadId: (found.find((t) => t.status !== "error") ?? found[0])?.id ?? null };
    },
    async sessionAction({ hostId, ...action }) {
      return host.call("sessionAction", action, call(hostId));
    },
    async setDaemonSwitch({ hostId, ...change }) {
      return host.call("setDaemonSwitch", change, { hostId, timeoutMs: 30000 });
    },
  });
  /** The model (bb's selector string) and thinking level a subagent session runs, from the roster of the machine it lives on. */
  async function childModel(
    environmentId: string | null,
    childRef: string,
  ): Promise<{ model?: string; level?: string } | undefined> {
    if (!environmentId) return undefined;
    try {
      const { hostId } = await bb.sdk.environments.get({ environmentId });
      const { sessions } = await host.call("roster", null, call(hostId));
      const row = sessions.find((r) => r.workerId === childRef || r.sessionId === childRef);
      if (!row?.model) return undefined;
      return {
        model: JSON.stringify([row.model.provider, row.model.id]),
        ...(row.thinking ? { level: row.thinking === "off" ? "none" : row.thinking } : {}),
      };
    } catch {
      return undefined;
    }
  }
  /** A bb thread attached to one Prime subagent, a child of the parent thread. */
  async function spawnChildThread(
    parent: { id: string; projectId: string; environmentId: string | null },
    childRef: string,
    parentSessionId: string,
    label: string,
  ): Promise<string> {
    // The thread's picker starts on what the subagent really runs (else bb would show the parent's model).
    const running = await childModel(parent.environmentId, childRef);
    const child = await bb.sdk.threads.spawn({
      ...(running?.model ? { model: running.model } : {}),
      ...(running?.level ? { reasoningLevel: running.level } : {}),
      projectId: parent.projectId,
      providerId: "prime",
      parentThreadId: parent.id,
      parentNotifications: "off",
      visibility: "visible",
      title: childThreadTitle(label),
      environment: { type: "reuse", environmentId: parent.environmentId! },
      pluginMetadata: { prime: { sessionId: childRef, parentSessionId } },
      input: [
        {
          type: "text",
          text: `[bb thread attached to Prime subagent ${label}]`,
          visibility: "agent-only",
          mentions: [],
        },
      ],
    });
    return child.id;
  }
  /** The link records of threads bb no longer has go: once when the server starts, and for each thread bb deletes. */
  async function sweepClaims(): Promise<void> {
    for (const h of await bb.sdk.hosts.list()) {
      const ids = await host.call("claimThreads", null, call(h.id)).catch(() => [] as string[]);
      const present = new Set<string>();
      for (let i = 0; i < ids.length; i += 200)
        for (const archived of [false, true])
          for (const t of await bb.sdk.threads.list({
            threadIds: ids.slice(i, i + 200),
            limit: 200,
            archived,
            includeHidden: true,
          }))
            present.add(t.id);
      const gone = ids.filter((id) => !present.has(id));
      if (gone.length) await host.call("forgetClaims", { threadIds: gone }, call(h.id)).catch(() => null);
    }
  }
  void sweepClaims().catch((error: unknown) => console.info(`prime: claim sweep failed: ${String(error)}`));
  let loggedEvent = false;
  bb.events.on("thread.deleted", async ({ thread }) => {
    for (const h of await bb.sdk.hosts.list())
      await host.call("forgetClaims", { threadIds: [thread.id] }, call(h.id)).catch(() => null);
  });
  for (const type of ["thread.archived", "thread.deleted"] as const)
    bb.events.on(type, async ({ thread }) => {
      if (!loggedEvent) {
        loggedEvent = true;
        console.info(`prime: ${type} payload thread keys: ${Object.keys(thread).join(",")}`);
      }
      let target = forkWorkerToUnload(thread.id, sessionThreads, hiddenForkSessions);
      sessionThreads.forget(thread.id);
      // A fork archived before the index saw it: the event's thread says what it is.
      if (!target && isHiddenFork(thread)) {
        const found = await resolve(thread.id).catch(() => null);
        if (found) target = { sessionId: found.sessionId, hostId: found.hostId };
      }
      if (!target) return;
      // A hidden fork keeps a Prime worker loaded until the daemon evicts it: the host lets it go once it is idle and unattached.
      // A thread opened on a session another client runs (Open in bb) is never one of these, and is never unloaded.
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id }).catch(() => null);
      if (metadata && resumeSessionPath(metadata)) return;
      await host.call("unloadWorker", { sessionId: target.sessionId }, call(target.hostId)).catch(() => null);
    });
  // The panel facts of a thread are read, not pushed (a pushed fact is a thread event and makes the app reload the message window).
  // The bridge, which sees the daemon's events, says when one changed (`bb prime changed`); the host says when the roster did.
  host.experimental_onSignal("rosterChanged", () => bb.rpc.experimental_invalidate(["roster"]));

  bb.providers.experimental_contributeEnv("prime", async ({ threadId }) => {
    if (!threadId) return [];
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId });
    const prime = childThreadMetadata(metadata);
    if (prime)
      return [
        { name: ATTACH_SESSION_ENV, value: prime.sessionId, reason: "bb thread bound to a Prime subagent session" },
      ];
    const resume = resumeSessionPath(metadata);
    return resume
      ? [{ name: RESUME_SESSION_ENV, value: resume, reason: "bb thread opened on an existing Prime session" }]
      : [];
  });
  // Each new delegation item on a Prime thread becomes a nested child thread attached to that subagent's session.
  // Overlapping event callbacks for one thread would both see no child yet and both spawn one: run them in turn.
  const perThread = serialPerKey();
  const renames = new RenameBackoff();
  bb.events.on("experimental_thread.events", ({ thread }) =>
    perThread(thread.id, async () => {
      if (thread.providerId !== "prime" || !thread.environmentId) return;
      void indexThread(thread.id);
      // The daemon session carries the bb thread's title, so the Prime sessions page and the TUI list it by that name.
      const titleKey = `named:${thread.id}`;
      // A session another client started (opened from the sessions page, or a subagent) keeps its own name.
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id });
      if (
        ownsSessionName(metadata) &&
        thread.title &&
        renames.allowed(thread.id, thread.title) &&
        (await bb.storage.kv.get<string>(titleKey)) !== thread.title
      ) {
        const target = await resolve(thread.id);
        const done = target
          ? await host
              .call("renameSession", { sessionId: target.sessionId, title: thread.title }, call(target.hostId))
              .then(() => bb.storage.kv.set(titleKey, thread.title))
              .then(() => true)
              .catch(() => false)
          : false;
        if (done) renames.succeeded(thread.id);
        else renames.failed(thread.id, thread.title);
      }
      const cursor = `delegations:${thread.id}`;
      for (let afterSeq = (await bb.storage.kv.get<number>(cursor)) ?? 0; ;) {
        const rows = await bb.sdk.threads.events.list({
          threadId: thread.id,
          types: ["item/started"],
          order: "asc",
          afterSeq: String(afterSeq),
          limit: "100",
        });
        for (const row of rows) {
          if (row.type !== "item/started" || row.data.item.type !== "delegation") continue;
          const { childRef, label } = row.data.item;
          const key = `child:${childRef}`;
          if (await bb.storage.kv.get<string>(key)) continue;
          await bb.storage.kv.set(key, await spawnChildThread(thread, childRef, row.data.providerThreadId, label));
        }
        if (!rows.length) return;
        afterSeq = rows[rows.length - 1]!.seq;
        await bb.storage.kv.set(cursor, afterSeq);
        if (rows.length < 100) return;
      }
    }).catch((error: unknown) => {
      // The thread can be deleted while its events are still queued.
      if (!threadIsGone(error)) throw error;
    }),
  );
}
