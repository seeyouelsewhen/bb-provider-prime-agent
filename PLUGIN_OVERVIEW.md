Start a thread, pick Prime Agent, and let it work in your repository from bb. The plugin connects to Prime Agent on the host machine and streams its work into the bb timeline.

## What you get

- **Prime's work, easy to read.** Messages, reasoning, Python cells with highlighting, file changes, images, cost and a context meter.
- **Subagents you can follow and steer.** A progress card on the parent thread and a thread of its own for each subagent. Message it, stop its turn, or cancel it.
- **All your Prime sessions in one place.** A Prime sessions page lists every session on the machine, including the ones you started in the terminal, and opens any of them in bb.
- **The thread tools you know.** Checkpoint forks, message edits, compaction, goals, background tasks with Stop, and `!cmd` shell commands, with Prime's own models and reasoning levels.
- **A look inside the session.** The Info tab shows the system prompt, Prime's harness with Roll back, heartbeats and what each subagent cost.

## How it works

The plugin talks to the Prime Agent already on the host and changes nothing in it; Prime keeps its own sign-in, models and billing. Prime runs with full access to the working folder, as in its terminal, so bb's approval modes and plan mode are not offered.

## Requirements

- [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) 0.10.7 or newer on the host. Run `prime-agent` once and type `/login`.
- macOS or Linux.
- Unofficial: not made or endorsed by Prime Intellect or the bb team.
