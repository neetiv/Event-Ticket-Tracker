#!/bin/bash
# One-time setup for running the ticketdata.com scraper on this Mac:
#   1. registers a self-hosted GitHub Actions runner for the repo and starts
#      it as a background service (starts automatically at login)
#   2. installs the keep-awake helper (keepawake.sh) as a login item, which
#      follows the dashboard's "Mac Scraper" on/off switch
# Safe to re-run. Requires the GitHub CLI (gh), logged in as a repo admin.
set -euo pipefail

REPO="neetiv/Event-Ticket-Tracker"
WORKER_URL="${WORKER_URL:-https://event-ticket-tracker.neeti-tickets.workers.dev}"
RUNNER_DIR="$HOME/actions-runner"
SUPPORT_DIR="$HOME/Library/Application Support/EventTicketTracker"
LABEL="com.eventtickettracker.keepawake"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
HERE="$(cd "$(dirname "$0")" && pwd)"

gh auth status >/dev/null 2>&1 || { echo "Log in to GitHub first: gh auth login"; exit 1; }

# ---- 1. GitHub Actions runner ----
if [ ! -f "$RUNNER_DIR/.runner" ]; then
  echo "Installing GitHub Actions runner into $RUNNER_DIR ..."
  case "$(uname -m)" in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
  VER=$(gh api repos/actions/runner/releases/latest -q .tag_name | sed 's/^v//')
  mkdir -p "$RUNNER_DIR"
  cd "$RUNNER_DIR"
  curl -fsSL -o runner.tar.gz "https://github.com/actions/runner/releases/download/v$VER/actions-runner-osx-$ARCH-$VER.tar.gz"
  tar xzf runner.tar.gz && rm runner.tar.gz
  TOKEN=$(gh api -X POST "repos/$REPO/actions/runners/registration-token" -q .token)
  # Default labels already include self-hosted + macOS, which the workflow targets.
  ./config.sh --unattended --replace \
    --url "https://github.com/$REPO" --token "$TOKEN" \
    --name "$(scutil --get LocalHostName)-scraper"
else
  echo "Runner already configured in $RUNNER_DIR"
fi
cd "$RUNNER_DIR"
./svc.sh install >/dev/null 2>&1 || true   # already installed is fine
./svc.sh start >/dev/null 2>&1 || true
./svc.sh status | tail -1

# ---- 2. Keep-awake helper ----
mkdir -p "$SUPPORT_DIR" "$HOME/Library/LaunchAgents"
cp "$HERE/keepawake.sh" "$SUPPORT_DIR/keepawake.sh"
chmod +x "$SUPPORT_DIR/keepawake.sh"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$SUPPORT_DIR/keepawake.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>WORKER_URL</key><string>$WORKER_URL</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$SUPPORT_DIR/keepawake.log</string>
  <key>StandardErrorPath</key><string>$SUPPORT_DIR/keepawake.log</string>
</dict>
</plist>
PLIST
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Keep-awake helper installed (log: $SUPPORT_DIR/keepawake.log)"
echo "Done. Toggle it from the dashboard: Alerts & Settings → Mac Scraper."
