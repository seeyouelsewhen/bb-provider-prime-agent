# Troubleshooting

| You see                                                                 | What to do                                                                                                     |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `connect ENOENT .../daemon.sock`, or bb says Prime Agent is not running | Run `prime-agent` once in a terminal, then `/exit`. `prime-agent status` shows whether its service runs.       |
| `The prime model catalog is empty` or `No models available`             | Prime is not signed in. Run `prime-agent` and type `/login`.                                                   |
| bb says Prime Agent needs an update                                     | Prime Agent is older than 0.10.7, or lacks a command the plugin needs (bb names it). Run `prime-agent update`. |
| `Refusing to install without confirmation`                              | The install had no terminal to confirm in. Add `--yes`.                                                        |
| `bb: command not found`                                                 | Run `npx --package bb-app bb settings cli-command install`, then open a new terminal.                          |
| `prime-agent: command not found`                                        | Open a new terminal, or add `~/.local/bin` to your `PATH`.                                                     |
| `bb is not running at http://127.0.0.1:...`                             | Open the bb app, or run `npx bb-app@latest start`.                                                             |
| `npx bb-app` fails with a Node.js error                                 | Install Node.js 22.19 or newer.                                                                                |
| `provider-prime` is missing from `bb plugin list`                       | Run the install again; `bb plugin install-jobs` shows what happened.                                           |
| The Install button in bb shows a warning triangle                       | Hover it. Usually another copy of the plugin is installed, for example from a folder: remove that one first.   |
| After Stop, a session you started in the terminal stops updating in bb  | bb lets go of the thread after Stop. Send a message from bb to follow the session again.                       |

## Model and effort

The composer picker applies when you send a message, not when you click the picker. This also applies to threads
opened from an existing Prime session and to subagent threads. If a message is queued, the change applies when that
message runs. For existing Prime sessions, use plugin v0.2.17 or newer.

bb's logs are in `~/.bb/logs/`. Prime's errors name their log file under `~/.prime/agent/logs/`.

## Report a problem

- **This plugin** (Prime threads in bb, the Prime sessions page, installing the plugin): https://github.com/seeyouelsewhen/bb-provider-prime-agent/issues
- **bb itself:** https://github.com/get-bb/bb/issues
- **Prime Agent itself**, also in its own terminal: https://github.com/PrimeIntellect-ai/prime-agent/issues

For this plugin, include the output of:

```sh
bb --version; prime-agent --version; uname -sm
bb plugin list | grep -A2 provider-prime
prime-agent status
```

Remove tokens and private paths first. For security problems, see [SECURITY.md](../SECURITY.md).
