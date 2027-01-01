#!/bin/bash
# Temporary: what does a Mac do while the end-to-end test waits? Reads the output of the test from $1.
log=$1
graph() { sed -n '/^Call graph:/,/^Total number in stack/p' "$1" | head -"$2" | cut -c1-200; }
lines=0 quiet=$SECONDS done=
while true; do
  echo "$(date +%T) load $(sysctl -n vm.loadavg) | $(memory_pressure -Q 2>/dev/null | tail -1)"
  ps -Aro pcpu=,pid=,comm= | head -7 | sed 's|/.*/||; s/^/         /'
  now=$(wc -l < "$log" 2>/dev/null || echo 0)
  if [ "$now" != "$lines" ]; then lines=$now quiet=$SECONDS; fi
  if [ -z "$done" ] && [ "$(grep -c '^ok' "$log")" -ge 3 ] && [ $((SECONDS - quiet)) -gt 25 ]; then
    done=1
    echo "$(date +%T) ## nothing for 25 s, last: $(tail -1 "$log" | cut -c1-120)"
    for name in WindowServer replayd; do
      sudo sample "$name" 2 -file "/tmp/$name.txt" >/dev/null 2>&1; echo "## $name"; graph "/tmp/$name.txt" 60
    done
    ps -Ao pid=,pcpu=,command= | grep -E 'Xrra Display|Google Chrome|chrome-headless' | grep -v grep | cut -c1-230
    for pid in $(ps -Aro pid=,command= | grep -E 'Xrra Display|Google Chrome for Testing' | grep -v 'grep\|crashpad' | head -7 | awk '{print $1}'); do
      sample "$pid" 2 -file "/tmp/p$pid.txt" >/dev/null 2>&1; echo "## $(ps -o command= -p "$pid" | grep -oE 'MacOS/.*' | cut -c1-90)"; graph "/tmp/p$pid.txt" 45
    done
    sudo spindump -notarget 3 20 -file /tmp/spindump.txt >/dev/null 2>&1
    echo "$(date +%T) ## looked at everything"
  fi
  sleep 3
done
