#!/bin/sh
# Compatibility check: installs Prime Agent from a release channel (stable | beta), starts its daemon without signing in, and runs the plugin's
# daemon tests against it (`npm run compat`). Used by .github/workflows/compatibility.yml; run it the same way in a clean container.
set -eu
CHANNEL="${1:-stable}"
export PRIME_AGENT_RELEASE_CHANNEL="$CHANNEL"
curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
VERSION="$(prime-agent --version)"
echo "Prime Agent $VERSION ($CHANNEL)"
# `prime-agent list` does not start a daemon on Linux; start one on its own socket (no model, no login).
export PRIME_AGENT_DAEMON_SOCKET="${TMPDIR:-/tmp}/prime-compat-daemon.sock"
prime-agent --mode daemon --daemon-socket "$PRIME_AGENT_DAEMON_SOCKET" >daemon.log 2>&1 &
DAEMON=$!
trap 'kill $DAEMON 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do [ -S "$PRIME_AGENT_DAEMON_SOCKET" ] && break; sleep 1; done
npm run compat
echo "compatible: Prime Agent $VERSION ($CHANNEL)"
