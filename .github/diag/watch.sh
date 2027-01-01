#!/bin/bash
# Temporary: what does a Mac do while the end-to-end test waits? Reads the output of the test from $1.
log=$1
unused() { sed -n '/^Call graph:/,/^Total number in stack/p' "$1" | head -"$2" | cut -c1-200; }
lines=0 quiet=$SECONDS done=
while true; do
  echo "$(date +%T) load $(sysctl -n vm.loadavg) | $(memory_pressure -Q 2>/dev/null | tail -1)"
  ps -Aro pcpu=,pid=,comm= | head -7 | sed 's|/.*/||; s/^/         /'
  now=$(wc -l < "$log" 2>/dev/null || echo 0)
  if [ "$now" != "$lines" ]; then lines=$now quiet=$SECONDS; fi
  if [ -z "$done" ] && [ "$(grep -c '^ok' "$log")" -ge 4 ] && [ $((SECONDS - quiet)) -gt 25 ]; then
    done=1
    echo "$(date +%T) ## nothing for 25 s, last: $(tail -1 "$log" | cut -c1-120)"
    sudo spindump -notarget 3 20 -file /tmp/spindump.txt >/dev/null 2>&1
    echo "$(date +%T) ## looked at everything"
  fi
  sleep 5
done
