#!/bin/bash
# Temporary: says whether the icon service of macOS answers. With "wake" it is started anew first.
job=$(launchctl print "gui/$(id -u)" | grep -oE 'com\.apple\.iconservices\.[A-Za-z.]*agent' | head -1)
echo "$(date +%T) $1: service ${job:-not found}"
launchctl print "gui/$(id -u)/$job" | grep -E '^\s+(state|pid|runs|last exit code|spawn type|active count|job state) ' | tr -s '\t ' ' ' | tr '\n' ';'; echo
if [ "$1" = wake ]; then launchctl kickstart -k "gui/$(id -u)/$job"; echo "kickstart: $?"; fi
/tmp/icons || echo "no answer: $?"
ps -Ao pid=,uid=,etime=,comm= | grep -i iconserv
