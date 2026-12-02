#!/bin/bash
# Removes everything install.sh set up: the keep-awake helper and the
# self-hosted runner (unregistered from GitHub too).
set -uo pipefail
REPO="neetiv/Event-Ticket-Tracker"
RUNNER_DIR="$HOME/actions-runner"
LABEL="com.eventtickettracker.keepawake"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "$HOME/Library/Application Support/EventTicketTracker"
echo "Keep-awake helper removed"

if [ -d "$RUNNER_DIR" ]; then
  cd "$RUNNER_DIR"
  ./svc.sh stop 2>/dev/null; ./svc.sh uninstall 2>/dev/null
  TOKEN=$(gh api -X POST "repos/$REPO/actions/runners/remove-token" -q .token)
  ./config.sh remove --token "$TOKEN"
  cd ~ && rm -rf "$RUNNER_DIR"
  echo "Runner removed"
fi
