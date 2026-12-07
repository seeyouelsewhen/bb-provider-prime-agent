# Prime Agent for bb

Run [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) in [bb](https://getbb.app): its messages, Python
cells, file changes and subagents in your bb threads, and every Prime session on your machine one click away.

https://github.com/user-attachments/assets/b710dacf-8f06-42e0-a3a0-fdbb6323553b

[Download the 19-second demo](https://github.com/seeyouelsewhen/bb-provider-prime-agent/releases/download/v0.2.16/prime-agent-for-bb-demo.mp4)

> Unofficial community plugin. It is not made or endorsed by Prime Intellect or by the bb team.

## Install

1. Install Prime Agent, run it once and sign in:

   On macOS or Linux:

   ```sh
   curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh
   prime-agent              # type /login, then /exit
   ```

   On Windows, in PowerShell:

   ```powershell
   irm https://app.primeintellect.ai/prime-agent/install.ps1 | iex
   prime-agent              # type /login, then /exit
   ```

2. In bb, open **Plugins**, search for **Prime Agent**, and click **Install**.

3. Start a new thread and choose **Prime Agent**.

You need bb 0.51 or newer, Prime Agent 0.10.7 or newer, and macOS, Linux or Windows (x64). Other ways to install, upgrade and remove
the plugin are in [docs/INSTALL.md](docs/INSTALL.md).

## What you get

- **Prime's work, easy to read:** messages, reasoning, Python cells with highlighting, file changes, images, cost and
  a context meter.
- **Subagents you can follow and steer:** a progress card on the parent thread and a thread of its own for each
  subagent. Message it, stop its turn, or cancel it.
- **All your Prime sessions in one place:** the Prime sessions page lists every session on the machine, including the
  ones you started in the terminal, and opens them in bb. Archiving a thread opened from an existing Prime session does not stop that session.
- **The thread tools you know:** checkpoint forks, message edits, compaction, goals, background tasks with Stop, and
  `!cmd` shell commands, with Prime's own models and reasoning levels.
- **A look inside the session:** the Info tab shows the system prompt, Prime's harness with Roll back, heartbeats and
  what each subagent cost.

**Limits:** Prime runs with full access to the project folder, as in its terminal, so bb's approval modes and plan mode
are not available for Prime threads.

## Docs

[Install, upgrade, uninstall](docs/INSTALL.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) ·
[Compatibility](docs/COMPATIBILITY.md) · [Skill rows](docs/SKILL-ROWS.md) · [How it works](docs/ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) ·
[Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). Third-party code and the Prime Intellect symbol used as the icon are described in [NOTICE](NOTICE).
