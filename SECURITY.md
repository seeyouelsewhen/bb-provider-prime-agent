# Security

## Report a vulnerability

Report it privately through GitHub: the **Security** tab, then **Report a vulnerability**. Do not open a public
issue. Include the plugin, bb and Prime Agent versions and the steps to reproduce. Leave out real keys and tokens.

## What the plugin can reach

- **Your machine, with your permissions.** bb plugins run with full trust. Prime Agent runs the Python and shell
  commands its model writes, with your user's rights. It is not a sandbox, and bb's approval modes do not change that.
- **Prime Agent's local socket.** The plugin drives Prime through its Unix socket (`PRIME_AGENT_DAEMON_SOCKET`, or
  Prime's default path in the temp folder). Anyone who can open that socket can already drive Prime.
- **Prime's sign-in, for usage only.** To show your account limits, the plugin reads the tokens in Prime's `auth.json`
  and sends them only to `api.anthropic.com` and `chatgpt.com`.
- **Sessions from other clients.** Attaching with Open in bb does not change a session you started elsewhere.
  On your next message, bb can apply the model and effort you selected. Stop can interrupt the current turn; archiving
  or deleting the bb thread does not end the Prime session.
- **Files it writes.** `~/.agents/skills/bb` (the `bb` Python module and one small file per session) and its own data
  folder inside bb (which thread belongs to which session, and images from tool results). Skill arguments and result
  previews can appear in the bb timeline; avoid putting secrets in them.
