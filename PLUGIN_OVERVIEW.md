Start a thread, pick Prime Agent, and let it work in your repository from bb. The plugin connects to Prime Agent on the host machine and streams its work into the bb timeline: messages, Python cells, file changes and subagents.

## What you get

- **Prime's work, easy to read.** Python cells with highlighting and tracebacks, file changes, images, reasoning, cost and a context meter.
- **Subagents you can follow and steer.** A progress card on the parent thread, and a thread of its own for each subagent. Message it at any time, Stop its current turn, or cancel it from the thread menu.
- **All your sessions in one place.** A Prime sessions page lists every session on the machine, including the ones you started in the terminal. Search, rename, archive, or open any of them in bb with one click.
- **The thread tools you know.** Checkpoint forks, message edits, compaction, rename and archive, with Prime's own models, reasoning levels and service tiers.
- **Goals and long-running work.** A goal card with Pause, Resume and Clear. Background shells and cells appear as background tasks with a Stop button. `!cmd` runs a shell command in the session.
- **A window into the session.** The Info tab shows the system prompt, Prime's harness (memories, skills, notes) with Roll back, heartbeats, and what each subagent cost.
- **Prime's skills and prompts** on bb's Skills page and in the composer.
- **A `bb` module in Prime's Python**, so the agent can ask you a question with bb's form or call the thread's bb tools.

## Settings

- `Settings > Prime Agent`: turn Prime's auto-compaction and auto-retry on or off. They apply to every Prime session, the terminal included.

## How it works

The plugin talks to the Prime Agent that already runs on the host and changes nothing in it; Prime keeps its own sign-in, models and billing. Prime runs with full access to the working folder, as it does in its terminal, so bb's approval modes and plan mode are not offered. Opening a session you started in the terminal is safe: archiving or deleting its bb thread never stops or changes it.

## Requirements

- Install [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) 0.10.7 or newer on the host machine, and run `prime-agent` once to start it. Newer versions work; a thread shows one short notice when Prime is newer than the version the plugin was tested with.
- Sign in: run `prime-agent` and type `/login`.
- macOS or Linux.
- Unofficial: not made or endorsed by Prime Intellect or the bb team.
