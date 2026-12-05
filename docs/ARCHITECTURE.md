# Architecture

This is for people who want to change the plugin. To use it, read the [README](../README.md).

## The big picture

bb talks to agents through provider plugins. Prime Agent runs a daemon on the machine (one Unix socket, JSON lines) that
its own terminal UI uses too. This plugin sits between the two: it turns bb's provider requests into daemon commands, and
the daemon's session events into bb timeline updates. It never changes Prime Agent; everything goes through the daemon's
client commands, its session events, and files a plugin may write.

```text
bb app  <->  bb server (server.ts)  <->  bb host daemon (src/host.ts)
                                            |  provider bridge, one process per thread environment
                                            v  JSON lines over a Unix socket
                                      prime-agent daemon  ->  one worker per session
```

## Code map

**Entry points** (listed in `package.json` under `bb`):

- `server.ts` runs in the bb server. It registers the `prime` provider, the app RPC calls, the `bb prime` CLI, the usage
  source, and the spawner that gives each subagent its own bb thread.
- `src/host.ts` runs in bb's host daemon on the machine. It installs the `bb` Python skill into `~/.agents/skills/bb`,
  answers host calls (sessions roster, snapshots, goal, heartbeat and harness actions, settings) and exports the bridge.
- `src/bridge/bridge.ts` is the provider bridge: bb's bridge JSON-RPC on one side, `DaemonClient`
  (`src/bridge/daemon-client.ts`) on the other.
- `app.tsx` is the UI in the bb app. Its components live in `src/ui/`.

**The event pipeline.** `DaemonEventAdapter` (`src/bridge/daemon-events.ts`) turns daemon frames into `PrimeEvent`s;
`PrimeEventTranslator` (`src/delta-translation.ts`) turns those into bb thread deltas. One adapter and one translator per
attached session, and every delta of a session leaves through one serialized queue.

**Session details outside the transcript.** The Info tab, the harness tab and the goal card read cost, heartbeats,
schedules, harness and goal through plugin RPC (`snapshot` and `goal`; `src/ui/pushed.tsx`, `src/snapshot.ts`). When a
daemon event changes them, the bridge says so (`bb prime changed <thread>`) and the server invalidates that thread's
reads; nothing is polled. They are not pushed as extension state on purpose: bb stores every such update as a thread event and reloads
the message window for it, which made busy threads flicker. Only the quota notice is still pushed
(`src/bridge/coalesce.ts`). `src/bridge/projection.ts` tracks a session's subagents and kernel shells.

**Where to find a feature:**

| Feature                                  | Start here                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Python cell and tool rows                | `src/cell.ts`, `src/code-preview.ts`, `src/notice.ts`, `src/ui/cell-body.tsx`                            |
| Skill rows (`bb-row` metadata)           | `skill/src/bb/__init__.py`, `src/skill-calls.ts`, `src/skill-meta.ts`                                    |
| Plugin updates without a restart         | `src/bridge/shim.ts`, `src/bridge/logic-contract.ts`                                                     |
| `!cmd` shell turns                       | `src/user-bash.ts`                                                                                       |
| Subagent threads                         | `src/bridge/child-thread.ts`, `src/ui/cancel-subagent.tsx`, the spawner in `server.ts`                   |
| Prime sessions page and Open in bb       | `src/ui/sessions-page.tsx`, `src/ui/session-list.ts`, `src/session-catalog.ts`, `src/session-threads.ts` |
| Info tab, harness tab                    | `src/ui/info.tsx`, `src/ui/pushed.tsx`, `src/ui/harness-tab.tsx`                                         |
| Goal and quota cards                     | `src/composer-banners.tsx`, `src/panel.ts`                                                               |
| Background tasks and Stop                | `src/bridge/background-task.ts`                                                                          |
| Hidden forks (side chat and similar)     | `src/hidden-fork.ts`                                                                                     |
| Settings page                            | `src/ui/settings-page.tsx`, `src/prime-settings.ts`                                                      |
| Skills and prompt templates              | `src/native-roots.ts`, `src/bridge/skill-roots.ts`                                                       |
| Compatibility check against a real Prime | `scripts/compat.sh`, `tests/compat/`, `.github/workflows/compatibility.yml`                              |
| Account usage                            | `src/usage.ts`, `src/usage-source.ts`                                                                    |
| `bb` kernel module                       | `skill/` (Python), `src/bridge/bb-socket.ts`                                                             |
| `bb prime` CLI                           | `src/cli.ts`                                                                                             |

`components/`, `lib/` and `hooks/` are copied from bb's component registry. Change them upstream, not here.

## Rules the code keeps

- **A minimum Prime version; features are detected by command.** `SUPPORTED_DAEMON` in `src/bridge/bridge.ts` holds
  the oldest daemon schema revision the bridge drives and the newest it was tested with (both 31, Prime Agent 0.10.7). An
  older daemon is refused with a clear message. A newer one runs, with one notice per session. A command the daemon no
  longer knows turns off only its feature (`DaemonClient.unsupported`); a missing core command (`CORE_COMMANDS` in
  `src/bridge/daemon-client.ts`) is refused by name. Unknown events are ignored.
- **bb only owns what bb started.** Attaching to an existing Prime session preserves its model and effort.
  A message you send from bb can apply the model and effort selected there. Archive and delete only detach;
  Stop interrupts the current turn.
- **A subagent stays its parent's.** Its thread only attaches: it never creates, renames or kills the subagent's
  session. Messages from the thread reach the subagent as the owner's (a steer while it runs, a follow-up when it is
  idle). The subagent's picker shows its model and effort; your selection applies when you send it a message.
  Stop interrupts its current turn. Only **Cancel subagent** (thread menu or sessions page) cancels it;
  archive, delete and restarts only let go of the thread.
- **Hidden forks are not sessions of their own.** A Prime thread that bb or another plugin forks to work aside (bb's
  side chat, for example) is left off the sessions page, and its Prime worker is unloaded when the fork is archived or
  deleted.
- **A plugin update never interrupts work.** `src/bridge/shim.ts` loads a newer build beside the running one and moves
  a thread when it has no run, bb call, pending question or busy driven subagent. Changes to the shim itself need a
  fresh bridge process.
- **The plugin stores very little:** one record per thread (which bb thread belongs to which session file; removed when bb deletes the thread, and checked again when the server starts), images from
  tool results, and the `bb` module's files. Everything else is read from the daemon or Prime's session files.
- **Mirrored rules drift silently.** `levelsFor` and `tiersFor` in `src/bridge/bridge.ts` copy the daemon's rules for
  reasoning levels and service tiers. Re-record the catalog fixture when Prime changes them.

## The `bb` kernel module

`src/host.ts` installs `skill/` as `~/.agents/skills/bb`, hidden from the model's skill list; the thread's system prompt
mentions it instead. When a thread starts, the bridge writes `~/.agents/skills/bb/sessions/<sessionId>.json` with the
path of a per-bridge Unix socket. The module finds that file through `RLM_SESSION_ID` and sends one JSON line per call
(`tools`, `call`, `ask_user`, `notify`, plus automatic `stream` and `diff`). Subagent threads serve the
module too, on their own socket, so a subagent's tool rows land in its own thread; there `ask_user` and `ask_form`
refuse and tell the subagent to ask its parent. Outside a bb thread every call raises `RuntimeError`.

## Limits, and whose they are

"Prime" means only a Prime Agent change can lift the limit. "Ours" means the plugin chose it and could change it.

| Limit                                                     | Why                                                                                                                                                                                                                          | Whose |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Only full access; no approval modes, no plan mode         | Prime's agent loop has a hook before each tool call, but no client can answer it: the daemon has no command or event for that. Prime 0.10.7 has no plan mode. The bridge accepts `full` and refuses `plan`.                  | Prime |
| Auto-compaction and auto-retry are global, not per thread | The daemon commands that change them also write Prime's global settings file, and a new session cannot set them. No client command writes a project settings file.                                                           | Prime |
| Archiving a subagent's thread leaves the subagent running | The subagent belongs to its parent session, so bb's thread lifecycle (archive, delete, restart) only lets go of the thread. Cancel it with **Cancel subagent** in the thread menu or on the sessions page.                   | Ours  |
| Python skills installed through bb do not load in Prime   | bb's skill folders are passed to Prime as they are. A folder that is or holds a Python skill (it has a `pyproject.toml`) is left out, because Prime would import it in every bb kernel. None of bb's own skills is affected. | Ours  |
| bb cannot replace Prime's system prompt                   | Prime's system prompt explains its Python kernel to the model. Replacing it would remove that, so the bridge only appends bb's instructions.                                                                                 | Ours  |

## Tests

`tests/bridge.conformance.test.ts` drives the bridge against a fake daemon. `tests/replay.test.ts` replays recorded
daemon streams (`tests/fixtures/*.jsonl`) through the adapter and translator. `scripts/*-live.ts` record new streams from
a real daemon; see [CONTRIBUTING](../CONTRIBUTING.md). `scripts/compat.sh` installs Prime Agent from a release
channel, starts its daemon without signing in and invokes `npm run compat` to run `tests/compat/` against it; the Compatibility workflow does this
every week for the stable and beta channels and opens or updates an issue when it fails.
