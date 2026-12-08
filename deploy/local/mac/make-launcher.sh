#!/bin/bash
# make-launcher.sh: makes ~/Applications/ChoiBot.app, the app of ChoiBot on this Mac.
#
# Two kinds of app, both with the id com.choibot.launcher:
# - The window app: when the program ~/.choibot/bin/ChoiBot-window (from the release) is there and
#   starts on this Mac, it is the app's own program: ChoiBot in its own window. Its Info.plist has
#   the mark <key>ChoiBotWindow</key><string>2</string>, which the host command reads.
# - Else the launcher of today: a small script in a plain bundle. One click starts the Linux system
#   of ChoiBot when it is stopped and opens the page in the browser: it runs
#   `~/.choibot/bin/choibot start`.
# The app is made here, on this Mac (no download), so it has no download mark. Its icon is made here
# too (sips, iconutil) from the picture ~/.choibot/bin/choibot-icon.png, when it is there.
# install-mac.sh and `choibot update` run this file; `choibot remove` deletes the app.
#
# Written for the Mac's own bash (3.2).

set -u
umask 022
export LC_ALL=C

APP=$HOME/Applications/ChoiBot.app
NEW=$HOME/Applications/.ChoiBot.app.new
PICTURE=$HOME/.choibot/bin/choibot-icon.png
WINDOW=$HOME/.choibot/bin/ChoiBot-window
ID=com.choibot.launcher

# An app of this name that is not ours stays.
if [ -e "$APP" ] && ! grep -q "<string>$ID</string>" "$APP/Contents/Info.plist" 2>/dev/null; then
  printf '✖ %s is not the launcher of ChoiBot: it stays as it is.\n' "$APP" >&2
  exit 1
fi

# A new empty app in $NEW: the app is made in full there, and only then takes the place of the old
# one. Its icon is not made yet (icon_ok goes to 0 when the icon fails).
new_bundle() {
  icon_ok=1
  rm -rf -- "$NEW"
  mkdir -p "$NEW/Contents/MacOS" "$NEW/Contents/Resources"
}

# The start of Info.plist, the same in both kinds of app. $1 is the version of the app: 1 for the
# launcher of today, 2 for the window app.
plist_head() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$ID</string>
  <key>CFBundleName</key>
  <string>ChoiBot</string>
  <key>CFBundleDisplayName</key>
  <string>ChoiBot</string>
  <key>CFBundleExecutable</key>
  <string>ChoiBot</string>
  <key>CFBundleIconFile</key>
  <string>ChoiBot</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$1</string>
  <key>CFBundleVersion</key>
  <string>$1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
PLIST
}

# The icon: the picture in the sizes of an icon set, then one .icns file in the app being made.
# With no picture the app has the plain icon. Ends with 1 when the icon could not be made.
make_icon() {
  [ -f "$PICTURE" ] || return 0
  set_dir=$HOME/.choibot/ChoiBot.iconset
  rm -rf -- "$set_dir"
  mkdir -p "$set_dir"
  ok=1
  for n in 16 32 64 128 256 512; do
    sips -z "$n" "$n" "$PICTURE" --out "$set_dir/p$n.png" >/dev/null 2>&1 || ok=0
  done
  if [ "$ok" = 1 ]; then
    x2='@2x' # the name part of a double-size picture
    mv "$set_dir/p16.png" "$set_dir/icon_16x16.png"
    cp "$set_dir/p32.png" "$set_dir/icon_16x16$x2.png"
    mv "$set_dir/p32.png" "$set_dir/icon_32x32.png"
    mv "$set_dir/p64.png" "$set_dir/icon_32x32$x2.png"
    cp "$set_dir/p128.png" "$set_dir/icon_128x128.png"
    rm -f "$set_dir/p128.png"
    cp "$set_dir/p256.png" "$set_dir/icon_128x128$x2.png"
    mv "$set_dir/p256.png" "$set_dir/icon_256x256.png"
    mv "$set_dir/p512.png" "$set_dir/icon_256x256$x2.png"
    iconutil -c icns "$set_dir" -o "$NEW/Contents/Resources/ChoiBot.icns" >/dev/null 2>&1 || ok=0
  fi
  rm -rf -- "$set_dir"
  [ "$ok" = 1 ]
}

# The launcher of today (version 1). LSUIElement: the script shows no Dock icon and no menus.
script_app() {
  new_bundle || return 1
  plist_head 1 >"$NEW/Contents/Info.plist" || return 1
  cat >>"$NEW/Contents/Info.plist" <<'PLIST' || return 1
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

  # The app's program: the host command's start (it opens the page). A stop shows the line of the
  # host command in a dialog; the whole output goes to ~/.choibot/launcher.log.
  cat >"$NEW/Contents/MacOS/ChoiBot" <<'SCRIPT' || return 1
#!/bin/bash
# ChoiBot.app: starts the Linux system of ChoiBot when it is stopped, and opens the page.
log=$HOME/.choibot/launcher.log
if [ ! -x "$HOME/.choibot/bin/choibot" ]; then
  osascript -e 'display alert "ChoiBot is not installed on this Mac." message "Paste the install line of ChoiBot in Terminal." giving up after 600' >/dev/null 2>&1
  exit 1
fi
"$HOME/.choibot/bin/choibot" start </dev/null >"$log" 2>&1
rc=$?
if [ "$rc" != 0 ]; then
  line=$(grep -m 1 '^✖ ' "$log" | sed 's/^✖ //')
  # The line goes in as an argument: no text of the log is in the source of the script.
  osascript -e 'on run argv' -e 'display alert (item 1 of argv) message (item 2 of argv) giving up after 600' -e 'end run' \
    "ChoiBot did not start." "${line:-See ~/.choibot/launcher.log.}" >/dev/null 2>&1
fi
exit "$rc"
SCRIPT
  chmod 0755 "$NEW/Contents/MacOS/ChoiBot" || return 1
  make_icon || icon_ok=0
}

# The program check: `ChoiBot --check` prints "ChoiBot window 2" and ends with 0, with no window. A
# Mac has no tool that stops a command after a time, so the check runs in the background and this
# loop stops it after 10 s: a program that hangs then counts as a program that does not start.
window_starts() {
  chk_out=$HOME/.choibot/window-check.out
  rm -f -- "$chk_out"
  "$NEW/Contents/MacOS/ChoiBot" --check </dev/null >"$chk_out" 2>/dev/null &
  chk_pid=$!
  chk_end=$((SECONDS + 10))
  while kill -0 "$chk_pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$chk_end" ]; then
      # KILL, not TERM: a program that hangs can also hang on TERM.
      kill -9 "$chk_pid"
      break
    fi
    sleep 1
  done
  wait "$chk_pid"
  chk_rc=$?
  chk_line=0
  grep -qxF 'ChoiBot window 2' "$chk_out" && chk_line=1
  rm -f -- "$chk_out"
  [ "$chk_rc" = 0 ] && [ "$chk_line" = 1 ]
}

# The window app (version 2): the program of the release is the app's own program. No LSUIElement:
# the app has a Dock icon and menus. NSPrincipalClass: the program is an AppKit app.
# NSHighResolutionCapable: sharp text on a Retina screen. NSAllowsLocalNetworking: the window loads
# the console's page over http from localhost.
window_app() {
  new_bundle || return 1
  cp -- "$WINDOW" "$NEW/Contents/MacOS/ChoiBot" || return 1
  chmod 0755 "$NEW/Contents/MacOS/ChoiBot" || return 1
  plist_head 2 >"$NEW/Contents/Info.plist" || return 1
  cat >>"$NEW/Contents/Info.plist" <<'PLIST' || return 1
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>ChoiBotWindow</key>
  <string>2</string>
</dict>
</plist>
PLIST
  # The icon goes in before the signature, because the signature covers all files of the app.
  make_icon || icon_ok=0
  # An ad-hoc signature, made here (no certificate, no password): it binds the program, Info.plist
  # and the icon into one app, and a Mac with an Apple chip runs only signed programs.
  codesign --force --sign - "$NEW" >/dev/null 2>&1 || return 1
  # The check runs the signed program in the app being made. Its stderr (and the line of bash
  # about a check that was stopped) goes nowhere.
  window_starts 2>/dev/null
}

# The window app when the program is there and starts. A program that is there but does not start
# (a broken file, an older macOS) gets the line below and the launcher of today. No program (a
# release of before the window app): the launcher of today, with no line.
kind=script
if [ -f "$WINDOW" ]; then
  if window_app; then
    kind=window
  else
    printf 'ChoiBot opens in your browser: its own window could not be made on this Mac.\n' >&2
  fi
fi
if [ "$kind" = script ]; then
  script_app || exit 1
fi
[ "$icon_ok" = 1 ] || printf '! The icon of ChoiBot.app could not be made: the app has the plain icon.\n' >&2

rm -rf -- "$APP"
mv -- "$NEW" "$APP" || exit 1
# Finder and the Dock read the app again.
touch "$APP"
if [ "$kind" = window ]; then
  printf '  The app: ~/Applications/ChoiBot.app (ChoiBot in its own window).\n'
else
  printf '  The launcher: ~/Applications/ChoiBot.app (one click starts ChoiBot and opens its page).\n'
fi
