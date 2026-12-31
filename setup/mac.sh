#!/bin/bash
# SPDX-License-Identifier: MIT
# Makes Xrra Display on this Mac and puts it into Applications. To start it, type this in Terminal:
#   bash ~/Downloads/Xrra-Display-main/setup/mac.sh
# Written for bash 3.2, which every Mac has. Double-clicking does not work: macOS blocks scripts that were downloaded.
set -u

NODE_SITE=https://nodejs.org/dist
SETUP="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAKE="$SETUP/make.mjs"
# Not in the unpacked folder: Documents and Desktop are often in iCloud, which would copy every file.
WORK="$HOME/Library/Caches/XrraDisplaySetup"
# Empty until start_log.
LOG=
APP='Xrra Display'
APPS=/Applications

say() {
  printf '%s\n' "$1"
  [ -z "$LOG" ] || printf '%s\n' "$1" >>"$LOG"
}

fail() {
  say ''
  say "That did not work. $1"
  [ -z "$LOG" ] || say "The details are in $LOG"
  exit 1
}

start_log() {
  mkdir -p "$WORK" || fail 'Your Library folder cannot be written to.'
  { printf 'Setup of Xrra Display, %s\n' "$(date)" >"$WORK/setup.log"; } 2>/dev/null ||
    fail "The folder $WORK cannot be written to, probably because the setup was once started with sudo. This line deletes the folder and asks for your Mac's password. Then run this again.

  sudo rm -rf \"$WORK\""
  LOG="$WORK/setup.log"
}

# Sets ARCH to the processor's name in Node.js.
check_system() {
  local version
  version="$(sw_vers -productVersion)"
  [ "${version%%.*}" -ge 13 ] || fail "Xrra Display needs macOS 13 or newer. This Mac has $version."
  # Not uname -m, which says x86_64 when Terminal itself runs through Rosetta.
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then ARCH=arm64; else ARCH=x64; fi
  [ "$(df -Pk "$HOME" | awk 'NR == 2 { print $4 }')" -gt 3000000 ] || fail 'The disk is too full. Free 3 GB, then run this again.'
  printf 'macOS %s, %s, in %s\n' "$version" "$ARCH" "$SETUP" >>"$LOG"
}

# The order matters: without the tools, xcrun itself makes macOS offer them, again and again.
tools_ready() {
  local folder
  folder="$(xcode-select -p 2>/dev/null)" && [ -d "$folder" ] &&
    { [ -e "$folder/usr/bin/clang" ] || [ -d "$folder/Toolchains" ]; } &&
    xcrun clang --version >>"$LOG" 2>&1 && xcrun make --version >>"$LOG" 2>&1 &&
    [ -d "$(xcrun --show-sdk-path 2>>"$LOG")" ]
}

get_tools() {
  local tries=0
  tools_ready && return
  if xcode-select -p >/dev/null 2>&1 && [ -d "$(xcode-select -p)/Toolchains" ]; then
    fail 'Open Xcode once and agree to its licence, then run this again.'
  fi
  say "Apple's command line tools are missing. They are free and build a small part of the app."
  say 'macOS now shows a window that offers them. Click Install and agree to the licence. This can take 10 minutes or more.'
  xcode-select --install >>"$LOG" 2>&1
  say 'The setup goes on by itself when they are ready.'
  until tools_ready; do
    tries=$((tries + 1))
    [ "$tries" -lt 720 ] || fail "Apple's tools did not arrive within an hour. Install them with this line, then run this again: xcode-select --install"
    printf .
    sleep 5
  done
  printf '\n'
}

# Whether this Node.js is new enough, fits the processor and came with npm.
node_fits() { [ -x "$1" ] && "$1" "$MAKE" --check "$ARCH" >/dev/null 2>&1; }

download() {
  curl -fsSL --retry 3 --connect-timeout 30 -o "$2" "$1" 2>>"$LOG" ||
    fail 'The download from nodejs.org did not get through. Check the internet connection, then run this again.'
}

# Sets NODE.
get_node() {
  local found hash name version file="$WORK/node.tar.gz" folder="$WORK/node"
  while IFS= read -r found; do
    if [ -n "$found" ] && node_fits "$found"; then
      NODE="$found"
      say 'Node.js, which builds the app, is already on this Mac.'
      return
    fi
  done <<EOF
$(type -aP node)
EOF
  NODE="$folder/bin/node"
  # The file is written last, so that an interrupted setup is not taken for a finished one.
  [ -f "$folder/ready" ] && node_fits "$NODE" && return

  say 'Getting Node.js, which builds the app, from nodejs.org (50 MB). It is kept apart from your other programs.'
  download "$NODE_SITE/latest-v24.x/SHASUMS256.txt" "$WORK/SHASUMS256.txt"
  read -r hash name <<EOF
$(grep -E "^[0-9a-f]{64}  node-v24\.[0-9]+\.[0-9]+-darwin-$ARCH\.tar\.gz\$" "$WORK/SHASUMS256.txt")
EOF
  [ -n "$name" ] || fail 'nodejs.org did not say which file belongs to this Mac. Try again tomorrow.'
  version="${name#node-}"
  download "$NODE_SITE/${version%%-*}/$name" "$file"
  if [ "$(shasum -a 256 "$file" | cut -d ' ' -f 1)" != "$hash" ]; then
    rm -f "$file"
    fail 'The file from nodejs.org arrived damaged and was deleted. Run this again.'
  fi
  rm -rf "$folder"
  mkdir -p "$folder"
  tar -xzf "$file" -C "$folder" --strip-components 1 2>>"$LOG" || fail 'Node.js could not be unpacked. Run this again.'
  rm -f "$file"
  node_fits "$NODE" || fail 'Node.js does not start on this Mac.'
  touch "$folder/ready"
}

quit_app() {
  local tries=0
  pgrep -x "$APP" >/dev/null || return 0
  say 'Closing the running Xrra Display.'
  pkill -x "$APP"
  while pgrep -x "$APP" >/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || return 1
    sleep 0.5
  done
}

# The old app stays until the new one is complete, and comes back if the last step fails.
install_app() {
  local made="$WORK/$APP.app" target new old
  # The downloaded source is marked as coming from the internet, and its pictures carry that mark into the app.
  xattr -dr com.apple.quarantine "$made" 2>>"$LOG"
  codesign --verify --deep --strict "$made" >>"$LOG" 2>&1 || fail 'The new app is damaged. Run this again.'
  # Accounts without administrator rights have their own Applications folder.
  if [ ! -w "$APPS" ]; then
    APPS="$HOME/Applications"
    mkdir -p "$APPS"
  fi
  target="$APPS/$APP.app"
  new="$APPS/.$APP.new.app"
  old="$APPS/.$APP.old.app"
  rm -rf "$new" "$old"
  ditto "$made" "$new" 2>>"$LOG" || {
    rm -rf "$new"
    fail "The app could not be copied to $APPS."
  }
  if [ -e "$target" ]; then
    quit_app || fail 'Xrra Display is still open. Quit it, then run this again.'
    mv "$target" "$old" 2>>"$LOG" || {
      rm -rf "$new"
      fail 'macOS does not let Terminal replace the old app. Turn on Terminal in System Settings, Privacy & Security, App Management, then run this again.'
    }
  fi
  mv "$new" "$target" 2>>"$LOG" || {
    [ ! -e "$old" ] || mv "$old" "$target"
    rm -rf "$new"
    fail "The app could not be put into $APPS. Nothing was changed."
  }
  if [ -e "$old" ]; then
    rm -rf "$old"
    # macOS ties a permission to one build. The old entries would still look switched on, but do nothing.
    tccutil reset ScreenCapture dev.xrra.display >>"$LOG" 2>&1
    tccutil reset Accessibility dev.xrra.display >>"$LOG" 2>&1
  fi
  rm -rf "$made"
  open "$target" 2>>"$LOG" || fail "The app is in $APPS, but it does not open."
}

main() {
  # Before anything is written: what sudo makes belongs to root, and every later run without it would fail.
  [ "$(uname -s)" = Darwin ] || fail 'This script is for the Mac.'
  [ "$(id -u)" != 0 ] || fail 'Start it without sudo. It needs no administrator rights.'
  start_log
  say 'This makes Xrra Display on your Mac and puts it into Applications. Leave this window open.'
  say 'It downloads about 350 MB and takes 5 to 15 minutes.'
  say ''
  check_system
  get_tools
  # Settings of other tools on this Mac that would change how Node.js runs.
  unset NODE_OPTIONS
  get_node
  # It says what went wrong.
  "$NODE" "$MAKE" "$WORK" "$LOG" || exit 1
  install_app
  say ''
  say "Done. Xrra Display is in $APPS and opens now."
  say 'If macOS asks whether Xrra Display and its helper may find devices on local networks, click Allow both times. The picture then takes the fastest way.'
  say 'The app also needs two permissions, again after every update: Screen & System Audio Recording, so that your devices can show the screen, and Accessibility, so that touch and keyboard work. The app shows you where.'
}

# Loading the file without running it is for the tests.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
