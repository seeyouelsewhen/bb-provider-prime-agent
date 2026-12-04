# Prime Agent for bb

Use [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) inside [bb](https://getbb.app). Pick **Prime Agent** in a
thread and watch it work in your project: its messages, Python cells, file changes and subagents show up in the bb
timeline, and every Prime session on your machine is one click away.

It is for people who already like Prime Agent and want its sessions in bb, next to their other agents.

![Hand Prime a task in bb: it fixes the bug, charts the data and delegates the rest.](docs/screenshots/thread.png)

_Hand Prime a task in bb: it fixes the bug, charts the data and delegates the rest._

> Unofficial community plugin. It is not made or endorsed by Prime Intellect or by the bb team.

## Install

1. Install Prime Agent and sign in:

   ```sh
   curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh
   prime-agent        # then type /login
   ```

2. Install the plugin: in bb, open **Plugins**, search for **Prime Agent**, and click **Install**. Or install it
   straight from GitHub:

   ```sh
   bb plugin install git:https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
   ```

   bb asks you to confirm, because plugins run with full trust on your machine.

3. In bb, start a new thread and choose **Prime Agent**.

You need bb 0.51 or newer, Prime Agent 0.10.7, and macOS or Linux.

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

**bb says Prime Agent is not running.** Run `prime-agent list` once; it starts Prime in the background.

**bb says Prime Agent needs an update.** This version of the plugin works with Prime Agent 0.10.7. A newer Prime Agent
needs a newer plugin.

**Does anything leave my machine?** The plugin talks only to Prime Agent on your machine. One exception: to show your
account limits, it reads Prime's sign-in and asks Anthropic or ChatGPT for your usage.

## From source

You need Node.js.

```sh
git clone https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
cd bb-provider-prime-agent
npm install
bb plugin install .
```

To update a source install: `git pull && bb plugin build . && bb plugin reload provider-prime`. Prime Agent updates
itself; bb's update button runs `prime-agent update` for you.

## More

- [How the plugin works](docs/ARCHITECTURE.md), for contributors
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)
- `bb prime stats|context|heartbeats <thread>` prints a session's numbers in the terminal

## License

[MIT](LICENSE). Third-party code is listed in [NOTICE](NOTICE). "Prime", "Prime Agent" and "Prime Intellect" are names
of Prime Intellect, used here only to say which software this plugin works with. The icon is an original drawing.
