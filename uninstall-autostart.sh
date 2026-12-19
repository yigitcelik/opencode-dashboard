#!/bin/sh
# install-autostart.sh ile kurulan launchd servislerini kaldirir
UID_N="$(id -u)"
launchctl bootout "gui/$UID_N/com.opencode.dashboard.server" 2>/dev/null || true
launchctl bootout "gui/$UID_N/com.opencode.dashboard.publish" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/com.opencode.dashboard.server.plist" \
      "$HOME/Library/LaunchAgents/com.opencode.dashboard.publish.plist"
echo "Kaldirildi."
