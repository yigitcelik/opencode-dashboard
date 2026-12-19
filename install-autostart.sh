#!/bin/sh
# macOS'de sunucuyu (panel + issue watcher) oturum acilisinda otomatik baslatir ve
# sunucu calismasa bile Pages'i saatlik gunceller. Gecici iptal: uninstall-autostart.sh
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node)"
GH="$(command -v gh)"
UID_N="$(id -u)"
LOGS="$HOME/Library/Logs/opencode-dashboard"
mkdir -p "$LOGS"

cat > "$HOME/Library/LaunchAgents/com.opencode.dashboard.server.plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.opencode.dashboard.server</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>$DIR/server.js</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOGS/server.log</string>
  <key>StandardErrorPath</key><string>$LOGS/server.err.log</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(dirname "$NODE"):$(dirname "$GH"):$(dirname "$(command -v opencode || echo /usr/bin)"):$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict></plist>
EOF

cat > "$HOME/Library/LaunchAgents/com.opencode.dashboard.publish.plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.opencode.dashboard.publish</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>$DIR/publish-stats.js</string><string>--push</string>
  </array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOGS/publish.log</string>
  <key>StandardErrorPath</key><string>$LOGS/publish.err.log</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(dirname "$NODE"):$(dirname "$GH"):$(dirname "$(command -v opencode || echo /usr/bin)"):$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict></plist>
EOF

launchctl bootout "gui/$UID_N/com.opencode.dashboard.server" 2>/dev/null || true
launchctl bootout "gui/$UID_N/com.opencode.dashboard.publish" 2>/dev/null || true
launchctl bootstrap "gui/$UID_N" "$HOME/Library/LaunchAgents/com.opencode.dashboard.server.plist"
launchctl bootstrap "gui/$UID_N" "$HOME/Library/LaunchAgents/com.opencode.dashboard.publish.plist"

echo "Kurulum tamam:"
echo "  - Sunucu (panel + watcher) oturum acilisinda otomatik baslar: http://127.0.0.1:8787"
echo "  - Pages her saat basinda otomatik guncellenir (sunucu kapali olsa bile)"
echo "  - Loglar: $LOGS/"
