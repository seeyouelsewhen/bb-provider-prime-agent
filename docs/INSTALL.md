# Install, upgrade and remove

## Requirements

| You need    | Version                                                  | Check                     |
| ----------- | -------------------------------------------------------- | ------------------------- |
| OS          | macOS or Linux (x86_64 or arm64), or Windows (x64)       | `uname -sm` (macOS/Linux) |
| bb          | 0.51 or newer                                            | `bb --version`            |
| Prime Agent | 0.10.7 or newer                                          | `prime-agent --version`   |
| Node.js     | 22.19+, 24 or 26, only to run bb without the desktop app | `node -v`                 |

## Install

1. **Install Prime Agent, run it once, and sign in.**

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

   The first run also starts Prime's background service, which bb talks to. If the shell says
   `prime-agent: command not found`, open a new terminal.

2. **Install the plugin.** In bb, open **Plugins**, search for **Prime Agent**, and click **Install**. Or use the
   terminal:

   ```sh
   bb plugin install git:https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
   ```

   bb asks you to confirm, because plugins run with full trust on your machine. In a script, add `--yes`. To install a
   specific release, add its tag, for example `...bb-provider-prime-agent.git@v0.2.6`.

   No `bb` command? In bb, open **Settings → General → bb CLI** and click **Install**, or run
   `npx --package bb-app bb settings cli-command install`.

3. **Start a thread** in bb and choose **Prime Agent**.

### Linux server, without the desktop app

```sh
npx bb-app@latest start                                # keep it running (tmux, systemd, ...)
npx --package bb-app bb settings cli-command install   # puts bb on your PATH
```

Then follow steps 1 and 2. bb prints its address when it starts; `npx bb-app stop` stops it.

### From source

```sh
git clone https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
cd bb-provider-prime-agent
npm install
bb plugin install .
```

To update a source install: `git pull && bb plugin build . && bb plugin reload provider-prime`.

## Check that it works

```sh
bb plugin list | grep -A1 provider-prime    # provider-prime@<version>  running
bb provider list                            # a row: prime  Prime Agent
bb provider models prime                    # your Prime models
```

On Windows, use `bb plugin list` without `grep`. `No models available` means Prime is not signed in: run
`prime-agent` and type `/login`.

## Upgrade

```sh
bb plugin outdated
bb plugin update provider-prime
prime-agent update                  # Prime Agent updates itself
```

After a plugin update, running work stays on the old build until it goes idle. Changes to the update mechanism itself
may require starting a new bb bridge process. See [COMPATIBILITY.md](COMPATIBILITY.md) for Prime Agent versions.

## Uninstall

```sh
bb plugin remove provider-prime
rm -r ~/.agents/skills/bb           # the bb skill the plugin added
```

Prime Agent and your sessions stay. To remove Prime Agent too, delete `~/.local/bin/prime-agent` and
`~/.local/share/prime-agent`. On Windows, delete `$HOME\.local\bin\prime-agent.cmd`,
`$HOME\.local\bin\prime-agent`, and `$HOME\.local\share\prime-agent` instead. Delete `~/.prime/agent` only if you also want to lose your sessions and sign-in.

## More options

- **Pin or roll back the plugin:** `bb plugin install --yes git:https://github.com/seeyouelsewhen/bb-provider-prime-agent.git@v0.2.5`.
- **Turn it off for a while:** `bb plugin disable provider-prime` and `bb plugin enable provider-prime`.
  `bb plugin safe-mode on` stops every plugin you installed; `off` starts them again.
- **Prime Agent channels:** `prime-agent update --stable`, `--nightly`, or `--rollback`. One exact version:
  `curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | PRIME_AGENT_VERSION=0.10.7 sh`.
- **Scripts and CI:** add `--yes` to `bb plugin install`. Prime's `/login` is interactive, so sign in once by hand.
- **No sudo:** everything lives in your home folder: `~/.local` (Prime Agent), `~/.bb` (bb and its plugins), `~/.prime`
  (Prime's sessions and settings) and `~/.agents/skills/bb` (the `bb` skill).
- **Behind a proxy (untested):** the Prime installer, `npx` and `git` follow `HTTPS_PROXY`; Node.js reads an extra CA
  certificate from `NODE_EXTRA_CA_CERTS`. Do not turn off TLS checks.
- **Telemetry:** the plugin sends none. Prime Agent sends pseudonymous usage metrics; `prime-agent telemetry off` turns
  them off.
- **What leaves your machine:** the plugin talks only to Prime Agent on your machine, except that it reads Prime's
  sign-in to show your Anthropic or ChatGPT usage limits.
