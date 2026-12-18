#!/bin/zsh
# Install/start the autonomous self-evolution loop + watchdog as launchd agents.
set -e
ROOT="$HOME/Documents/ai/RoundTableV4/Deltic-Ncode"
UID_=$(id -u)
PLIST_DIR="$HOME/Library/LaunchAgents"

cat > "$PLIST_DIR/com.deltic.evolve.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.deltic.evolve</string>
<key>ProgramArguments</key><array>
<string>/opt/anaconda3/bin/python3</string>
<string>$ROOT/auto_evolve.py</string>
</array>
<key>WorkingDirectory</key><string>$ROOT</string>
<key>StandardOutPath</key><string>$ROOT/run-local/evolve-loop.out</string>
<key>StandardErrorPath</key><string>$ROOT/run-local/evolve-loop.out</string>
<key>RunAtLoad</key><true/>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
<key>EVOLVE_CONCURRENCY</key><string>4</string>
<key>EVOLVE_HEAVY_CONCURRENCY</key><string>1</string>
</dict>
</dict></plist>
PLIST

cat > "$PLIST_DIR/com.deltic.evolve-watchdog.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.deltic.evolve-watchdog</string>
<key>ProgramArguments</key><array>
<string>/opt/anaconda3/bin/python3</string>
<string>$ROOT/evolve_watchdog.py</string>
</array>
<key>WorkingDirectory</key><string>$ROOT</string>
<key>StandardOutPath</key><string>$ROOT/run-local/evolve-watchdog.out</string>
<key>StandardErrorPath</key><string>$ROOT/run-local/evolve-watchdog.out</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
</dict></plist>
PLIST

launchctl bootout "gui/$UID_/com.deltic.evolve" 2>/dev/null || true
launchctl bootout "gui/$UID_/com.deltic.evolve-watchdog" 2>/dev/null || true
launchctl bootstrap "gui/$UID_" "$PLIST_DIR/com.deltic.evolve.plist"
launchctl bootstrap "gui/$UID_" "$PLIST_DIR/com.deltic.evolve-watchdog.plist"
echo "✓ evolve loop + watchdog installed"
