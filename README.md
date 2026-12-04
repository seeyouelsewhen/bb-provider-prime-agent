# Prime Agent for bb

Use [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) inside [bb](https://getbb.app). Pick **Prime Agent** in a
thread and watch it work in your project: its messages, Python cells, file changes and subagents show up in the bb
timeline, and every Prime session on your machine is one click away.

It is for people who already like Prime Agent and want its sessions in bb, next to their other agents.

![Hand Prime a task in bb: it fixes the bug, charts the data and delegates the rest.](docs/screenshots/thread.png)

_Hand Prime a task in bb: it fixes the bug, charts the data and delegates the rest._

> Unofficial community plugin. It is not made or endorsed by Prime Intellect or by the bb team.

## Requirements

| You need       | Version                                                  | Check                   |
| -------------- | -------------------------------------------------------- | ----------------------- |
| macOS or Linux | any recent version, x86_64 or arm64                      | `uname -sm`             |
| bb             | 0.51 or newer                                            | `bb --version`          |
| Prime Agent    | 0.10.7 or newer                                          | `prime-agent --version` |
| git            | any                                                      | `git --version`         |
| Node.js        | 22.19+, 24 or 26, only to run bb without the desktop app | `node -v`               |

## Install

1. **Install Prime Agent, start it once, and sign in.**

   ```sh
   curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh
   prime-agent --version    # 0.10.7 or newer
   prime-agent              # type /login, then /exit
   ```

   The first `prime-agent` run also starts Prime's background service, which bb talks to. If the shell says
   `prime-agent: command not found`, open a new terminal.

2. **Install the plugin.** In bb, open **Plugins**, search for **Prime Agent**, and click **Install**. Or use the
   terminal:

   ```sh
   bb plugin install git:https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
   ```

   bb asks you to confirm, because plugins run with full trust on your machine. In a script, add `--yes`. To install a
   specific release, add its tag: `...bb-provider-prime-agent.git@v0.1.2`.

   No `bb` command? In bb, open **Settings → General → bb CLI** and click **Install**, or run
   `npx --package bb-app bb settings cli-command install`.

3. **Start a thread** in bb and choose **Prime Agent**.

### Linux server, without the desktop app

```sh
npx bb-app@latest start                                # keep it running (tmux, systemd, ...)
npx --package bb-app bb settings cli-command install   # puts bb on your PATH
```

Then follow steps 1 and 2 above. bb prints its address when it starts; `npx bb-app stop` stops it.

## What you get

- **Prime's work, easy to read.** Messages, reasoning, tool calls, Python cells with highlighting and tracebacks, file
  changes and images, with the cost and a context meter that shows how close the next compaction is.
- **Subagents you can follow and steer.** When Prime starts a subagent, the parent thread shows a card with its
  progress, and the subagent gets its own thread. Send it a message at any time, press Stop to interrupt its current
  turn, or cancel it from the thread menu.
- **All your sessions in one place.** The **Prime sessions** page lists every session on this machine, including the
  ones you started in the terminal. Search them, rename or archive them, and open any of them in bb with one click.
- **The thread tools you know.** Fork from a checkpoint, edit an earlier message, compact, rename and archive. Pick the
  model, reasoning level and service tier from Prime's own list.
- **Goals and long-running work.** A goal card above the composer with Pause, Resume and Clear. Shells and cells that
  run in the background appear as bb background tasks with a Stop button. Start a message with `!` to run a shell
  command in the session.
- **A window into the session.** The thread's Info tab shows the system prompt, Prime's harness (its memories, skills and notes)
  with Roll back, heartbeats you can pause, and what each subagent cost.
- **Prime's skills and prompts in bb.** They appear on bb's Skills page and in the composer.

![Subagents work in their own threads. Review every change they make.](docs/screenshots/subagents.png)

_Subagents work in their own threads. Review every change they make._

![Python cells with readable code and real output.](docs/screenshots/python-cell.png)

_Python cells with readable code and real output._

![Every Prime session on your machine, subagents nested; sessions open in bb are tagged.](docs/screenshots/sessions.png)

_Every Prime session on your machine, subagents nested; sessions open in bb are tagged._

### Let the agent talk to you through bb

In a bb thread, Prime's Python has a small `bb` module. The agent can ask you a question with bb's own form, and the cell
waits for your answer:

```python
answer = await bb.ask_user("Deploy to prod?", options=["yes", "no"])
```

It can also call the thread's bb tools (`bb.call`) and post a progress line (`bb.notify`). See
[`skill/SKILL.md`](skill/SKILL.md).

## Good to know

**Does it change Prime Agent?** No. It talks to the Prime Agent that already runs on your machine. Prime keeps its own
sign-in, models and billing. The plugin only adds the small `bb` skill to `~/.agents/skills/bb`.

**Can Prime ask before it edits files?** No. Prime runs with full access to the project folder, as it does in its
terminal. bb's approval modes and plan mode are not available for Prime threads.

**What happens to sessions I started in the terminal?** Open them from the Prime sessions page. What you type in the
terminal shows up in the bb thread. Archiving or deleting that thread never stops, renames or changes the session. The
Stop button stops the current turn; send a message from bb afterwards to keep following the session.

**What happens to a subagent when I archive its thread?** Nothing. The subagent belongs to its parent session, so
archiving or deleting its bb thread only closes the thread. To end the subagent, choose **Cancel subagent** in the
thread menu.

**Does anything leave my machine?** The plugin talks only to Prime Agent on your machine. One exception: to show your
account limits, it reads Prime's sign-in and asks Anthropic or ChatGPT for your usage.

## Check that it works

```sh
bb plugin list | grep -A1 provider-prime    # provider-prime@0.1.2  running
bb provider list                            # a row: prime  Prime Agent
bb provider models prime                    # your Prime models
```

If the last command prints `No models available`, Prime is not signed in: run `prime-agent` and type `/login`.

## Upgrade

```sh
bb plugin outdated                  # is there a newer plugin?
bb plugin update provider-prime
```

Prime Agent updates on its own: `prime-agent update`. Newer versions work. The first time a thread runs on a version
newer than the one this plugin was tested with, it shows one short notice.

## Uninstall

```sh
bb plugin remove provider-prime
rm -r ~/.agents/skills/bb           # the bb skill the plugin added
```

Prime Agent and your Prime sessions stay. To remove Prime Agent too, delete `~/.local/bin/prime-agent` and
`~/.local/share/prime-agent`. Delete `~/.prime/agent` only if you also want to lose your sessions and sign-in.

## Troubleshooting

| You see                                                                 | What to do                                                                                                                                 |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `connect ENOENT .../daemon.sock`, or bb says Prime Agent is not running | Prime's background service is not running. Run `prime-agent` once in a terminal, then `/exit`. `prime-agent status` shows whether it runs. |
| `The prime model catalog is empty` or `No models available`             | Prime is not signed in. Run `prime-agent` and type `/login`.                                                                               |
| `Refusing to install without confirmation`                              | The install ran without a terminal to confirm in. Add `--yes`.                                                                             |
| bb says Prime Agent needs an update                                     | Your Prime Agent is older than 0.10.7, or lacks a command the plugin needs (bb names it). Run `prime-agent update`.                        |
| `bb: command not found`                                                 | Run `npx --package bb-app bb settings cli-command install`, then open a new terminal.                                                      |
| `prime-agent: command not found`                                        | Open a new terminal, or add `~/.local/bin` to your `PATH`.                                                                                 |
| `bb is not running at http://127.0.0.1:...`                             | Open the bb app, or run `npx bb-app@latest start`.                                                                                         |
| `npx bb-app` fails with a Node.js error                                 | Install Node.js 22.19 or newer.                                                                                                            |
| `provider-prime` is missing from `bb plugin list`                       | Run the install again; `bb plugin install-jobs` shows what happened.                                                                       |

bb's logs are in `~/.bb/logs/`. Prime's errors name their log file under `~/.prime/agent/logs/`.

## Compatibility

| Plugin | bb    | Prime Agent                          |
| ------ | ----- | ------------------------------------ |
| 0.2.1+ | 0.51+ | 0.10.7 or newer (tested with 0.10.7) |
| 0.1.x  | 0.51+ | 0.10.7 only                          |

On a newer Prime Agent, a feature Prime no longer offers turns off instead of breaking the thread. Every week a check runs
the plugin's tests against the newest Prime Agent from the stable and beta channels; when one fails, it opens an issue
named "Compatibility: Prime Agent <version>". New releases are listed in the [changelog](CHANGELOG.md).

## Report a problem

Report each problem where it can be fixed:

- **This plugin** (Prime threads in bb, the Prime sessions page, installing this plugin):
  https://github.com/seeyouelsewhen/bb-provider-prime-agent/issues
- **bb itself:** https://github.com/get-bb/bb/issues
- **Prime Agent itself**, also in its own terminal: https://github.com/PrimeIntellect-ai/prime-agent/issues

For this plugin, include the output of:

```sh
bb --version; prime-agent --version; uname -sm
bb plugin list | grep -A2 provider-prime
prime-agent status
```

Remove tokens and private paths first. For security problems, see [SECURITY.md](SECURITY.md).

## Advanced

**Install an older release, or pin one.** Add the release tag to the source:

```sh
bb plugin install --yes git:https://github.com/seeyouelsewhen/bb-provider-prime-agent.git@v0.1.1
```

**Turn the plugin off for a while.** `bb plugin disable provider-prime`, and `bb plugin enable provider-prime` to turn it
back on. To check whether any plugin causes a problem, `bb plugin safe-mode on` stops every plugin you installed;
`bb plugin safe-mode off` starts them again.

**Prime Agent release channels.** `prime-agent update --stable` and `prime-agent update --nightly` switch the channel,
and `prime-agent update --rollback` restores the previous version. To install one exact version, run
`curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | PRIME_AGENT_VERSION=0.10.7 sh`.

**Scripts and CI.** Add `--yes` to `bb plugin install`. Prime's sign-in (`/login`) is interactive, so sign in once by
hand on each machine.

**No sudo needed.** Everything installs in your home folder: `~/.local` (Prime Agent), `~/.bb` (bb and its plugins),
`~/.prime` (Prime's sessions and settings) and `~/.agents/skills/bb` (the `bb` skill).

**Behind a proxy.** We have not tested this. The Prime installer (`curl`), `npx` and `git` follow the usual
`HTTPS_PROXY` variable, and Node.js reads an extra company CA certificate from `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.
Do not turn off TLS checks.

**Telemetry.** The plugin sends none. Prime Agent sends pseudonymous usage metrics (never prompts, code or file paths);
`prime-agent telemetry off` turns them off.

**Read the code before you install.** Clone the repository, read it, and install from the folder (see
[From source](#from-source)).

## From source

You need Node.js.

```sh
git clone https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
cd bb-provider-prime-agent
npm install
bb plugin install .
```

To update a source install: `git pull && bb plugin build . && bb plugin reload provider-prime`.

## More

- [How the plugin works](docs/ARCHITECTURE.md), for contributors
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)
- `bb prime stats|context|heartbeats <thread>` prints a session's numbers in the terminal

## License

[MIT](LICENSE). Third-party code is listed in [NOTICE](NOTICE). "Prime", "Prime Agent" and "Prime Intellect" are names
of Prime Intellect, used here only to say which software this plugin works with. The icon is the Prime Intellect symbol, used only to
identify the agent this plugin connects to.
