#!/usr/bin/env bash
# Deploys the voice Worker (wrangler.voice.jsonc) without dropping a call.
#
# Deploying a Worker resets the durable objects it defines, and a reset VoiceSession loses its
# live call. So this deploys only when the voice bundle changed, and only once no call is up:
# it waits for zero active calls, locks out new ones (services/dialer.ts assertVoiceUnlocked
# refuses them, nothing charged), checks again, deploys, and unlocks only once the new version
# is serving and Cloudflare has had time to retire the old one.
#
# Never deploy the voice Worker or change its secrets any other way: either restarts every call.
set -euo pipefail
cd "$(dirname "$0")/.."

CONFIG=wrangler.voice.jsonc
HOST=voice.call4.me
LOCK_SECONDS=300        # outlasts deploy + rollout + grace; expires on its own if this dies
ROLLOUT_SECONDS=120     # longest to wait for the new version to answer /build
GRACE_SECONDS=60        # Cloudflare can keep running the old version briefly after a deploy
WAIT_SECONDS=3000       # longest to wait for calls to finish; a longer one fails this run, rerun it after
# Active rows older than the longest a call can last are stuck, not live. Holds stretch a call up
# to LIMITS.maxMinutes, which every call also gives Telnyx as its time limit; the 15 minutes on
# top cover queueing and ringing before that clock starts. A fixed 2 hours here once deployed
# over a call that had been on hold for that long, and the deploy restarted its session.
max_call_minutes=$(npx tsx -e 'import { LIMITS } from "./src/server/services/call-store"; console.log(LIMITS.maxMinutes)')
STALE_SECONDS=$(( (max_call_minutes + 15) * 60 ))
# A queued call with no carrier call this long never dialed, and one still dialing this long was never
# answered here: the cron's sweeps end both (services/dialer.ts NEVER_DIALED_MS, LOST_AFTER_MS).
read -r NEVER_DIALED_SECONDS LOST_SECONDS < <(npx tsx -e 'import { LOST_AFTER_MS, NEVER_DIALED_MS } from "./src/server/services/dialer"; console.log(NEVER_DIALED_MS / 1000, LOST_AFTER_MS / 1000)')

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
npx wrangler deploy -c "$CONFIG" --dry-run --outdir "$out" >/dev/null
# The contract is part of the build: the site deploy waits for /contract to match, and a
# comment-only session.ts change alters the contract without changing worker.js.
contract=$(scripts/voice-contract.sh)
build=$({ cat "$CONFIG" "$out/worker.js"; echo "$contract"; } | sha256sum | cut -c1-16)
live=$(curl -fsS --max-time 10 "https://$HOST/build" || true)
if [ "$live" = "$build" ]; then
  echo "voice worker unchanged ($build), not deploying"
  exit 0
fi
echo "voice worker $live -> $build"

d1() { npx wrangler d1 execute callbay --remote --json --command "$1"; }
active() {
  # A queued call with no carrier call after NEVER_DIALED_SECONDS never dialed (its request
  # ended; the cron fails it, services/dialer.ts failNeverDialed), so it isn't live. Nor is one
  # still dialing after LOST_SECONDS: nothing rings that long, and no session of ours is talking
  # on a call it was never told was answered (the cron hangs it up, services/dialer.ts settleLost).
  # The carrier kept call_fy0xpa05is539pzm (Dec 15) alive an hour past its ring with no answer or
  # hangup, and its row held this deploy, and the site deploy behind it, for the full wait: the
  # sweep that ends it ships with the site.
  d1 "SELECT COUNT(*) AS n FROM calls WHERE status IN ('queued','dialing','in_progress') AND created_at > (unixepoch() - $STALE_SECONDS) * 1000 AND NOT (status = 'queued' AND telnyx_call_control_id IS NULL AND created_at < (unixepoch() - $NEVER_DIALED_SECONDS) * 1000) AND NOT (status = 'dialing' AND created_at < (unixepoch() - $LOST_SECONDS) * 1000)" | jq -r '.[0].results[0].n'
}
lock() { d1 "INSERT INTO voice_deploys (id, locked_until) VALUES (1, (unixepoch() + $1) * 1000) ON CONFLICT (id) DO UPDATE SET locked_until = excluded.locked_until" >/dev/null; }

deadline=$((SECONDS + WAIT_SECONDS))
while :; do
  n=$(active)
  if [ "$n" = 0 ]; then
    lock "$LOCK_SECONDS"
    # A call that started before the lock landed shows up here; let it finish first.
    n=$(active)
    [ "$n" = 0 ] && break
    lock 0
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "gave up: $n call(s) still active after ${WAIT_SECONDS}s" >&2
    exit 1
  fi
  echo "waiting on $n active call(s)"
  sleep 15
done
if ! npx wrangler deploy -c "$CONFIG" --var "VOICE_BUILD:$build" --var "VOICE_CONTRACT:$contract"; then
  lock 0   # nothing was deployed, so nothing to wait out
  exit 1
fi
# Calls stay locked out until the new version answers and the old one has had time to retire. If
# the new version never shows up, the lock is left to expire rather than lifted early.
# Each step re-sets the lock to the most the rest can take, since a refused call is told to retry
# when the lock ends (dialer.ts VoiceDeployLocked): left at LOCK_SECONDS, calls refused in the
# final grace minute were told to wait about 4 minutes for a lock that lifted a minute later.
lock $((ROLLOUT_SECONDS + GRACE_SECONDS))
rollout=$((SECONDS + ROLLOUT_SECONDS))
until [ "$(curl -fsS --max-time 10 "https://$HOST/build" || true)" = "$build" ]; do
  if [ "$SECONDS" -ge "$rollout" ]; then
    echo "deployed, but $HOST still isn't serving $build; leaving the lock to expire" >&2
    exit 1
  fi
  sleep 5
done
lock "$GRACE_SECONDS"
sleep "$GRACE_SECONDS"
lock 0
echo "voice worker $build live, calls unlocked"
