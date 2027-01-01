#!/bin/bash
# Temporary: looks at the processes of a Mac while the Chrome of the end-to-end test does not open a window.
sink="$PWD/apps/desktop/native/macos/dist/event-sink"
chrome() { pgrep -f 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' | while read -r p; do ps -o command= -p "$p" | grep -q -- '--type=' || echo "$p"; done | head -1; }
opens() {
  local t=$SECONDS out
  out=$( (echo "place 200 200 400 300"; sleep 20) | "$sink" 2>/dev/null & p=$!; for _ in $(seq 1 20); do sleep 1; done; kill $p 2>/dev/null; wait $p 2>/dev/null)
  echo "## a plain window, $1: $(echo "$out" | grep -c '"did"') answers after $((SECONDS - t)) s: $(echo "$out" | grep '"did"' | head -1 | cut -c1-200)"
}
graph() { sed -n '/^Call graph:/,/^Total number in stack/p' "$1" | head -"$2" | cut -c1-210; }
until [ -n "$(chrome)" ]; do sleep 1; done
pid=$(chrome)
echo "## Chrome $pid appeared"
sleep 45
ps -p "$pid" >/dev/null || { echo '## gone, so it did not hang'; exit 0; }
mkdir -p shots
sample "$pid" 3 -file /tmp/chrome.txt >/dev/null 2>&1; echo "## Chrome"; graph /tmp/chrome.txt 90
for name in WindowServer replayd; do
  sudo sample "$name" 2 -file "/tmp/$name.txt" >/dev/null 2>&1; echo "## $name"; graph "/tmp/$name.txt" 45
done
main=$(pgrep -x 'Xrra Display' | head -1)
sample "$main" 2 -file /tmp/app.txt >/dev/null 2>&1; echo "## the app"; graph /tmp/app.txt 45
screencapture -x -D 1 shots/hang-1.png; screencapture -x -D 2 shots/hang-2.png
opens 'while Chrome hangs'
echo '## the log of the system'
log show --last 90s --style compact --predicate 'process CONTAINS "Google Chrome" AND (messageType == error OR messageType == fault)' 2>/dev/null | tail -30 | cut -c1-260
