#!/usr/bin/env bash
# Run xbrowser's real-browser e2e files against 极云浏览器 (jkj playwright-sys) instead of this machine.
#
#   tests/e2e/helpers/run-on-cloud.sh tests/e2e/browser.test.ts [more files…]
#
# - XBROWSER_CLOUD=1 sends every session the files create to the cloud; no browser is started here.
# - The files run one at a time: they share the default session, and the account's session slots
#   are shared with other tools.
# - XBROWSER_TEST_HOST is this machine's LAN address, so the fixture pages a test serves are
#   reachable from the cloud browser (tests/e2e/helpers/fixture-server.ts). Set it yourself when
#   the browser reaches this machine by another address.
# - Nothing of the user's own is touched: HOME is a scratch directory (no cloud.login is configured
#   there, so no login is ever read), the daemon gets a port and a session registry of its own, and
#   the chrome-bridge is pointed at a dead port.
# - At the end the daemon this run started is stopped and `xbrowser cloud gc` runs once, releasing
#   the cloud sessions whose owner is gone.
#
# Needs: `npm run build` (dist/cli.js); XBROWSER_CLOUD_MANAGER (the manager's address is not kept
# in the repository, and the scratch HOME has no config.json to read it from); and the key, as
# XBROWSER_CLOUD_API_KEY, XBROWSER_CLOUD_KEY_FILE, or the agent-cloud notes under the real home.
#
# Exit status: non-zero when any file failed. Costs a credit a minute per cloud session.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
CLI="$REPO/dist/cli.js"
VITEST="$REPO/node_modules/vitest/vitest.mjs"
REAL_HOME="${REAL_HOME:-$HOME}"
SCRATCH="${XBROWSER_E2E_SCRATCH:-$REPO/output/e2e-cloud}"

die() { echo "run-on-cloud: $*" >&2; exit 2; }

[ "$#" -ge 1 ] || die "usage: tests/e2e/helpers/run-on-cloud.sh tests/e2e/<file>.test.ts…"
[ -f "$CLI" ] && [ -f "$VITEST" ] || die "npm run build first (dist/cli.js and node_modules are needed)"
[ -n "${XBROWSER_CLOUD_MANAGER:-}" ] || die "set XBROWSER_CLOUD_MANAGER to the 极云浏览器 manager's URL"

# The key file as the product would resolve it under the real home; HOME is replaced below
KEY_FILE="${XBROWSER_CLOUD_KEY_FILE:-$REAL_HOME/.agents/private/playwright-manager/agent-cloud.md}"
if [ -z "${XBROWSER_CLOUD_API_KEY:-}" ] && [ ! -f "$KEY_FILE" ]; then
  die "no key: set XBROWSER_CLOUD_API_KEY, or XBROWSER_CLOUD_KEY_FILE (looked for the agent-cloud notes)"
fi

if [ -z "${XBROWSER_TEST_HOST:-}" ]; then
  XBROWSER_TEST_HOST="$(ipconfig getifaddr en0 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}')"
fi
case "$XBROWSER_TEST_HOST" in
  ''|127.*|localhost) die "set XBROWSER_TEST_HOST to this machine's LAN address (the cloud browser cannot reach its loopback)" ;;
esac

# This machine may be somebody's remote desktop and CI box at the same time: do not add to a saturated one
LOAD1="$(uptime | sed -E 's/.*load averages?: ([0-9.]+).*/\1/')"
CORES="$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 1)"
if ! awk -v l="$LOAD1" -v c="$CORES" 'BEGIN{exit !(l < 1.5 * c)}'; then
  die "load $LOAD1 on $CORES cores is too high to start (limit: 1.5 × cores); try again later"
fi

mkdir -p "$SCRATCH/home"
export HOME="$SCRATCH/home"
export XBROWSER_DAEMON_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
export XBROWSER_CLOUD=1
export XBROWSER_CLOUD_KEY_FILE="$KEY_FILE"
export XBROWSER_CLOUD_REGISTRY="$SCRATCH/cloud-sessions.json"
export XBROWSER_TEST_HOST
export XBROWSER_BRIDGE_HTTP="http://127.0.0.1:9"      # dead port: nothing in this run reaches the user's Chrome

# Local browsers xbrowser launched (main processes only): must stay 0 — a cloud run starts none
count_local_browsers() {
  ps -axo command= | grep -E 'MacOS/(Chromium|Google Chrome) .*--user-data-dir=/tmp/xbrowser-chrome-' \
    | grep -v -e '--type=' | grep -v grep | wc -l | tr -d ' '
}

cd "$REPO" || die "cannot enter $REPO"
BEFORE="$(count_local_browsers)"
echo "=== $(date '+%H:%M:%S') load $LOAD1 on $CORES cores   fixture host $XBROWSER_TEST_HOST   daemon port $XBROWSER_DAEMON_PORT"
echo "BEFORE  local xbrowser browsers: $BEFORE"

rc=0
for file in "$@"; do
  echo "--- $(date '+%H:%M:%S') $file"
  node "$VITEST" run --config vitest.e2e.config.ts "$file"
  [ $? -eq 0 ] || { rc=1; echo "--- FAILED: $file"; }
done

AFTER="$(count_local_browsers)"
echo "=== AFTER   local xbrowser browsers: $AFTER"
if [ "$AFTER" -gt "$BEFORE" ]; then
  rc=1
  echo "run-on-cloud: a local browser was started and left running — this run was not cloud-only" >&2
fi

echo "--- cleanup"
# The daemon registered under the scratch HOME on this run's port — nobody else's
node "$CLI" session kill --json < /dev/null > /dev/null 2>&1 || true
# One gc: releases the cloud sessions whose owner (that daemon, an exited test process) is gone
node "$CLI" cloud gc --json < /dev/null 2>/dev/null | node -e '
  let text = "";
  process.stdin.on("data", (chunk) => { text += chunk; }).on("end", () => {
    const start = text.indexOf("{");
    try {
      const data = JSON.parse(text.slice(start)).data || {};
      console.log(`cloud gc: released ${(data.released || []).length}, kept ${data.kept}, failed ${(data.failed || []).length}`);
    } catch {
      console.log("cloud gc: unreadable reply");
    }
  });'

exit $rc
