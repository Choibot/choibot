#!/bin/bash
# make-launcher.sh: makes ~/Applications/ChoiBot.app, the launcher of ChoiBot on this Mac.
#
# One click starts the Linux system of ChoiBot when it is stopped and opens the page. The app is
# a small script in a plain bundle: it runs `~/.choibot/bin/choibot start`. It is made here, on
# this Mac (no download), so it has no download mark. Its icon is made here too (sips, iconutil)
# from the picture ~/.choibot/bin/choibot-icon.png, when it is there.
# install-mac.sh and `choibot update` run this file; `choibot remove` deletes the app.
#
# Written for the Mac's own bash (3.2).

set -u
umask 022
export LC_ALL=C

APP=$HOME/Applications/ChoiBot.app
PICTURE=$HOME/.choibot/bin/choibot-icon.png
ID=com.choibot.launcher

# An app of this name that is not ours stays.
if [ -e "$APP" ] && ! grep -q "<string>$ID</string>" "$APP/Contents/Info.plist" 2>/dev/null; then
  printf '✖ %s is not the launcher of ChoiBot: it stays as it is.\n' "$APP" >&2
  exit 1
fi

NEW=$HOME/Applications/.ChoiBot.app.new
rm -rf -- "$NEW"
mkdir -p "$NEW/Contents/MacOS" "$NEW/Contents/Resources" || exit 1

cat >"$NEW/Contents/Info.plist" <<PLIST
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
  <string>1</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

# The app's program: the host command's start (it opens the page). A stop shows the line of the
# host command in a dialog; the whole output goes to ~/.choibot/launcher.log.
cat >"$NEW/Contents/MacOS/ChoiBot" <<'SCRIPT'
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
chmod 0755 "$NEW/Contents/MacOS/ChoiBot"

# The icon: the picture in the sizes of an icon set, then one .icns file.
if [ -f "$PICTURE" ]; then
  set_dir=$HOME/.choibot/ChoiBot.iconset
  rm -rf -- "$set_dir"
  mkdir -p "$set_dir"
  ok=1
  for n in 16 32 64 128 256; do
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
    mv "$set_dir/p256.png" "$set_dir/icon_128x128$x2.png"
    iconutil -c icns "$set_dir" -o "$NEW/Contents/Resources/ChoiBot.icns" >/dev/null 2>&1 || ok=0
  fi
  rm -rf -- "$set_dir"
  [ "$ok" = 1 ] || printf '! The icon of ChoiBot.app could not be made: the app has the plain icon.\n' >&2
fi

rm -rf -- "$APP"
mv -- "$NEW" "$APP" || exit 1
# Finder and the Dock read the app again.
touch "$APP"
printf '  The launcher: ~/Applications/ChoiBot.app (one click starts ChoiBot and opens its page).\n'
