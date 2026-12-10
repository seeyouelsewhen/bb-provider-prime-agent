# Changelog

All notable changes to this plugin. Versions follow `version` in `package.json`.

## [0.2.24] - 2026-12-10

- List Windows as supported in the marketplace overview.

## [0.2.23] - 2026-12-07

- Ask Prime to refresh its model catalog when bb requests the model list.

## [0.2.22] - 2026-12-07

- Fix Windows daemon discovery, Prime executable detection, and bb tool transport.

## [0.2.21] - 2026-12-05

- Refresh the marketplace screenshots for the thread and subagent views.

## [0.2.20] - 2026-12-05

- Let standalone subagent threads go idle when Prime finishes without a final status update.

## [0.2.19] - 2026-12-05

- Finished background commands clear when a Python cell reads their result, even without a chat notice.
- A late shell snapshot cannot bring a finished command back.

## [0.2.18] - 2026-12-05

- Close the bb turn when Prime finishes but goes idle without a final status update.

## [0.2.17] - 2026-12-05

- Model and effort changes now apply on the first send after reconnecting to a Prime session.
- An idle thread no longer misses a plugin update when another thread is reconnecting.

## [0.2.16] - 2026-12-05

- Model changes in bb take effect on your next message, including threads opened from existing Prime sessions.
- Messages you send to a subagent in bb arrive as user messages, not agent inbox notes.

## [0.2.15] - 2026-12-05

- Fix: a finished subagent's thread no longer stays "running" in bb when bb runs it in a different plugin process than
  its parent.

## [0.2.14] - 2026-12-04

- A subagent's thread shows the subagent's real model and thinking level in the model picker.
- Picking another model in a subagent's thread switches that subagent for its next message.

## [0.2.13] - 2026-12-04

- Fix: skill rows only cover a skill's own Python module. Before, a markdown skill whose name matched a Python module
  (for example bb's "secrets" skill and Python's `secrets`) made that module's calls and results show as rows. Restart
  running Prime sessions to load the fix.

## [0.2.12] - 2026-12-04

- Subagent threads are titled with the subagent's name only.
- The bb module is silent outside a Prime kernel.

## [0.2.11] - 2026-12-04

- A thread stays active while a question waits for your answer, instead of showing idle.
- Agents are told to keep question options short; the details go in the description.
- Stop always clears a waiting turn.

## [0.2.10] - 2026-12-04

- Skill rows now come from the calls that really run: parallel calls (`asyncio.gather`), loops and nested calls each get
  their own row, in subagents too.
- A cell that only called skills is hidden; one that also printed keeps its row.
- Skill rows can never break a cell: if anything goes wrong you only lose the rows.

## [0.2.9] - 2026-12-04

- Subagents can use bb tools too: plans and tool rows land in the subagent's own thread, and questions go to the parent.
- Skill calls show as one clean row with the skill's name and its first argument; results are indented, never rewritten.
- A skill can declare a native bb row in its SKILL.md metadata (`bb-row: web-search`, `web-fetch`, `image-view`,
  `file-read`), so a search skill shows as "Searched the web". See [docs/SKILL-ROWS.md](docs/SKILL-ROWS.md).
- A plugin update now moves each thread to the new build at its own idle moment, without interrupting running work.
- Docs: fixed `docs/ARCHITECTURE.md`, which was garbled in 0.2.8.

## [0.2.8] - 2026-12-04

- Cleaner threads: messages between agents show as "From <name>" / "To <name>" rows with the text, background-task and
  heartbeat notices are one short line, and plumbing cells are hidden.
- One row per subagent, with a short title and a link to its thread.
- Subagents that keep working after a bb restart show as running in bb again, in the same thread.
- No more polling: the panels and status update when something changes.
- Fixes: a stopped run with a queued message no longer stays "running"; a refinement shows as "Memory updated", not a
  warning.

## [0.2.7] - 2026-12-04

- Docs: a shorter README. Install details, troubleshooting and compatibility moved to their own pages in `docs/`.

## [0.2.6] - 2026-12-04

- A subagent that keeps working after bb restarts gets a fresh thread in bb, so it shows as running again.
- Deleting a thread also removes the plugin's record of it.

## [0.2.5] - 2026-12-04

- Uses the Prime Agent symbol as its icon.

## [0.2.4] - 2026-12-04

- A new icon of its own, so the plugin is easy to tell apart in the marketplace and the Plugins page.

## [0.2.3] - 2026-12-04

- A message you send while the agent is working shows once, not twice.

## [0.2.2] - 2026-12-04

- CI: GitHub Actions updated to current versions.

## [0.2.1] - 2026-12-04

- Works with newer Prime Agent versions, not only 0.10.7. When Prime is newer than the version the plugin was tested
  with, each thread shows one quiet notice.
- A feature that a newer Prime no longer offers turns off instead of breaking the thread.
- If Prime Agent is too old, or lacks a command the plugin needs, bb says so clearly and names what is missing.
- A weekly check runs the plugin's tests against the newest Prime Agent from the stable and beta channels and opens an
  issue when one fails.
- The "Prime Agent is not running" hint now says to start Prime once with `prime-agent` and sign in.

## [0.2.0] - 2026-12-04

- Busy threads flicker less: cost, heartbeats, Prime's harness and the goal no longer reach the Info tab through the
  thread's timeline, so bb stops reloading "Loading latest messages" on every update.
- A prompt you type in Prime's terminal is never sent twice, even when bb holds it back under its concurrency limit.
- The goal card reads the goal straight from Prime and refreshes right after Pause, Resume or Clear.
- Docs: ARCHITECTURE describes how the Info tab reads its data.

## [0.1.3] - 2026-12-04

- Docs: an Advanced section in the README: pinning or rolling back a release, turning the plugin off, safe mode, Prime
  Agent release channels, scripts and CI, install paths, proxies, and telemetry.
- Docs: "Report a problem" says where each kind of problem goes: this plugin, bb, or Prime Agent.

## [0.1.2] - 2026-12-04

- Docs: a full install guide in the README: requirements, install on a desktop or a Linux server, a first-run sign-in,
  how to check, upgrade and uninstall, troubleshooting for common messages, compatibility, and how to report a problem.
- Docs: fixed the advice for "Prime Agent is not running": run `prime-agent` once (on a new machine, `prime-agent list`
  does not start it).

## [0.1.1] - 2026-12-04

- The marketplace description says the plugin is unofficial.

## [0.1.0] - 2026-12-04

First public release, for bb 0.51 and Prime Agent 0.10.7.

- Run Prime Agent in bb threads: messages, reasoning, Python cells, file changes, images, cost and a context meter.
- Checkpoint forks, message edits, compaction, rename and archive; Prime's models, reasoning levels and service tiers.
- Subagent cards on the parent thread, and a thread of their own for each subagent: message it, Stop its turn, or cancel it.
- Goal card, quota notice, `!cmd` shell commands, and background tasks with Stop.
- Prime sessions page: every session on the machine, with search, row actions and Open in bb. Opening a session you
  started elsewhere never stops or changes it.
- Prime's skills and prompt templates on bb's Skills page.
- Settings > Prime Agent for auto-compaction and auto-retry.
- Account usage limits on the provider page.
- The `bb` Python module for Prime (`ask_user`, `call`, `tools`, `notify`) and the `bb prime` CLI.
