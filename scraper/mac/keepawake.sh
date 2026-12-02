#!/bin/bash
# Keeps this Mac awake while the dashboard's "Mac Scraper" switch is on, so
# the self-hosted GitHub runner can pick up ticketdata.com scrape jobs.
# When the switch is off, it releases the wake lock and the Mac sleeps per
# its normal settings. Installed as a login item by install.sh — nothing to
# run by hand.
#
# Note: a sleeping Mac can't poll, so flipping the switch on takes effect
# the next time the Mac is awake. Closing a laptop lid still sleeps it
# unless it's on power with an external display.

WORKER_URL="${WORKER_URL:?WORKER_URL not set}"
POLL_SECONDS="${POLL_SECONDS:-60}"
CAF_PID=""

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

release() {
  if [ -n "$CAF_PID" ] && kill -0 "$CAF_PID" 2>/dev/null; then kill "$CAF_PID"; fi
  CAF_PID=""
}
trap 'release; exit 0' TERM INT

while true; do
  status=$(curl -sf --max-time 10 "$WORKER_URL/api/mac-scraper/status" || true)
  case "$status" in
    *'"enabled":true'*)
      if [ -z "$CAF_PID" ] || ! kill -0 "$CAF_PID" 2>/dev/null; then
        # -i: no idle sleep; -s: no system sleep while on AC power
        /usr/bin/caffeinate -is &
        CAF_PID=$!
        log "Mac scraper ON — keeping Mac awake (caffeinate pid $CAF_PID)"
      fi
      ;;
    *'"enabled":false'*)
      if [ -n "$CAF_PID" ]; then
        release
        log "Mac scraper OFF — Mac may sleep normally"
      fi
      ;;
    *)
      # Offline or Worker unreachable: keep whatever state we're in.
      ;;
  esac
  sleep "$POLL_SECONDS" & wait $!
done
