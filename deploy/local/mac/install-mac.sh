#!/bin/bash
# install-mac.sh: puts ChoiBot on this Mac. The pasted line gets it:
#
#   curl -fsSL https://<the site of ChoiBot>/mac | bash
#
# The five steps:
#   1/5 Check this Mac     macOS 14 or newer, 8 GB of memory, 15 GB free on the disk.
#   2/5 Get Linux          the signed release index, the release archive (checked by its size and
#                          SHA-256), the host command, the engine (Lima) and the Ubuntu image (each
#                          pinned by its SHA-256 in engine.lock).
#   3/5 Start Linux        the Linux system of ChoiBot starts. No folder of this Mac is shared.
#   4/5 Install ChoiBot    guest-setup.sh of the release runs in the Linux system, to its end.
#   5/5 Open ChoiBot       ChoiBot opens in its own window (ChoiBot.app) with the claim link of
#                          this Mac; when its window cannot be made, the browser opens it.
# This file does steps 1 and 2, then the host command (~/.choibot/bin/choibot start) does the rest.
#
# No sudo and no password on this Mac. All files go into ~/.choibot, plus the app
# ~/Applications/ChoiBot.app and the start at log-in ~/Library/LaunchAgents/com.choibot.vm.plist.
# The window of the app has web data that macOS keeps in ~/Library under the id com.choibot.launcher
# (WebKit, Caches, HTTPStorages, Cookies, Preferences, Saved Application State).
# `choibot remove` takes all of it away. Nothing is sent to a server of ChoiBot.
#
# Written for the Mac's own bash (3.2): no feature of bash 4.

# The whole file is read before the first step: bash reads the pasted line's pipe only to its end.
main() {
set -u
umask 077
export LC_ALL=C

CB=$HOME/.choibot
BIN=$CB/bin
RELEASE_DIR=$CB/release
NAMESPACE=choibot-release

# The release index of each chip: the signed list of the newest release (engine.lock has the
# same addresses). CHOIBOT_RELEASE_INDEX gives another one.
INDEX_URL_ARM64=https://github.com/Choibot/choibot/releases/latest/download/index-v2-arm64.json
INDEX_URL_X86_64=https://github.com/Choibot/choibot/releases/latest/download/index-v2.json

say() { printf '  %s\n' "$*"; }
stop() { printf '✖ %s\n' "$1" >&2; shift; for l in "$@"; do printf '  %s\n' "$l" >&2; done; exit 1; }
sha_of() { shasum -a 256 "$1" | cut -d' ' -f1; }
size_of() { wc -c <"$1" | tr -d ' '; }

# The test switch of the host command's tests (see choibot): the set-up files and the files of the
# host command from a folder of a test, in place of app/deploy/local of the checked archive.
TEST_DIR=${CHOIBOT_TEST_SETUP_DIR:-}
if [ -n "$TEST_DIR" ]; then
  printf '! TEST SWITCH: the set-up files come from %s, not from the checked release archive.\n' "$TEST_DIR" >&2
fi

# ---- 1/5 Check this Mac -------------------------------------------------------------------------
printf '\n1/5 Check this Mac\n'
say "Needs macOS 14, 8 GB of memory, 15 GB free."
[ "$(uname -s)" = Darwin ] || stop "This line is for a Mac."
[ "$(id -u)" != 0 ] || stop "Paste the line without sudo: ChoiBot installs for your own user."
macos=$(sw_vers -productVersion 2>/dev/null)
major=${macos%%.*}
case $major in '' | *[!0-9]*) stop "The version of macOS is not known." ;; esac
[ "$major" -ge 14 ] || stop "ChoiBot needs macOS 14 or newer. This Mac has macOS $macos." "Update macOS in System Settings, then paste the line again."
mem=$(( $(sysctl -n hw.memsize) / 1073741824 ))
[ "$mem" -ge 8 ] || stop "ChoiBot needs 8 GB of memory. This Mac has $mem GB."
[ "$mem" -ge 16 ] || say "This Mac has $mem GB of memory: ChoiBot works, but with 16 GB the agents have more room."
free=$(( $(df -k "$HOME" | awk 'NR == 2 { print $4 }') / 1048576 ))
[ "$free" -ge 15 ] || stop "ChoiBot needs 15 GB free on the disk. This Mac has $free GB free." "Free some space, then paste the line again."
for t in curl shasum ssh-keygen tar osascript caffeinate lsof sips iconutil; do
  command -v "$t" >/dev/null 2>&1 || stop "This Mac has no \"$t\": it is a part of macOS. Its system is not complete."
done
# The engine's sockets live in ~/.choibot/lima; macOS refuses a socket path of more than 104 characters.
s="$CB/lima/choibot/ssh.sock.1234567890123456"
[ "${#s}" -lt 104 ] || stop "The path of your home folder is too long for the engine ($HOME)."
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then chip=arm64; index=$INDEX_URL_ARM64; else chip=x86_64; index=$INDEX_URL_X86_64; fi
index=${CHOIBOT_RELEASE_INDEX:-$index}
if [ "$chip" = arm64 ]; then arch=aarch64 suffix=arm64; else arch=x86_64 suffix=x64; fi
say "macOS $macos, $mem GB of memory, $free GB free, chip: $chip."

# ---- 2/5 Get Linux ------------------------------------------------------------------------------
printf '\n2/5 Get Linux\n'
say "About 6 minutes for the steps 2 to 4."
mkdir -p "$BIN" "$RELEASE_DIR" || stop "The folder $CB could not be made."

# The signers of ChoiBot's releases (deploy/local/release-signers of the repository): a release
# index needs good signatures of 2 of them. A newer file that an update put here stays.
signers=$BIN/release-signers
cat >"$CB/signers.new" <<'SIGNERS'
# seq=2
# min-signatures=2
release@choibot namespaces="choibot-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK7a5LmRs9HDAd+JKHvgA9RomwRHy7nvXZOStqj0rIie
owner@choibot namespaces="choibot-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICe4nfX9+X6Nyj2me1junBKiDrTOU0CgVpns3EPd0hoC
release-b@choibot namespaces="choibot-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA05hpsK8sB5v7Qlimdqz0Ue8RC3Em0hMc6T6e0rSLS0
SIGNERS
seq_of() { sed -n 's/^# seq=\([0-9][0-9]*\)$/\1/p' "$1" 2>/dev/null | head -n 1; }
if [ -f "$signers" ] && [ "$(seq_of "$signers")" -gt "$(seq_of "$CB/signers.new")" ] 2>/dev/null; then
  rm -f -- "$CB/signers.new"
else
  mv -f -- "$CB/signers.new" "$signers"
fi
need=$(sed -n 's/^# min-signatures=\([0-9][0-9]*\)$/\1/p' "$signers" | head -n 1)
case $need in '' | *[!0-9]*) stop "The signers file is not valid." ;; esac
[ "$need" -ge 2 ] || stop "The signers file asks for fewer than 2 signatures."

# A download: https only (also each redirect), at most <max> bytes.
fetch() { # <address> <file> <max bytes>
  case $1 in https://*) ;; *) return 1 ;; esac
  rm -f -- "$2.part"
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fL --retry 3 --connect-timeout 20 \
    --speed-limit 1024 --speed-time 120 --max-filesize "$3" -sS -o "$2.part" "$1" && mv -f -- "$2.part" "$2"
}
# A value of a JSON file, read by the Mac's own JavaScript: "s:<text>", "n:<number>", "b:true",
# "a:<JSON list>", "null", "o" (an object) or "none" (no such key). The same reader as choibot.
JSON_JS='function run(argv) {
  var v = JSON.parse(argv[0]);
  var keys = argv[1].split(".");
  for (var i = 0; i < keys.length; i++) {
    if (v === null || typeof v !== "object" || !Object.prototype.hasOwnProperty.call(v, keys[i])) return "none";
    v = v[keys[i]];
  }
  if (v === null) return "null";
  if (typeof v === "string") return "s:" + v;
  if (typeof v === "number") return "n:" + String(v);
  if (typeof v === "boolean") return "b:" + String(v);
  if (Array.isArray(v)) return "a:" + JSON.stringify(v);
  return "o";
}'
jget() { osascript -l JavaScript -e "$JSON_JS" "$(cat "$1")" "$2" 2>/dev/null; }

# The signed release index.
re='^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~%+-]+)*/[A-Za-z0-9._-]+\.json$'
[[ $index =~ $re ]] || stop "The address of the release index is not valid ($index)."
w=$RELEASE_DIR/check
rm -rf -- "$w"
mkdir -p "$w"
name=${index##*/}
fetch "$index" "$w/$name" 1048576 || stop "The release index could not be downloaded ($index)."
v=$(jget "$w/$name" version)
case $v in n:[1-9]*) version=${v#n:} ;; *) stop "The release index has no release number." ;; esac
case $version in *[!0-9]*) stop "The release index has no release number." ;; esac
# An address of the newest release on GitHub: the signatures and the archive come from the folder
# of the index's own release.
re='^(https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases)/latest/download/[^/]+$'
if [[ $index =~ $re ]]; then rel_url=${BASH_REMATCH[1]}/download/v$version; else rel_url=${index%/*}; fi
fetch "$rel_url/$name.sigs" "$w/$name.sigs" 65536 || stop "The signatures of the release index could not be downloaded."
[ "$(jget "$w/$name.sigs" v)" = n:1 ] || stop "The signatures file of the release index is not of form 1."
count=$(jget "$w/$name.sigs" sigs.length)
case $count in n:[1-8]) count=${count#n:} ;; *) stop "The signatures file of the release index has no list of 1 to 8 signatures." ;; esac
# Each signer counts one time; each signature is checked with ssh-keygen and the signers file.
good=' '
i=0
while [ "$i" -lt "$count" ]; do
  p=$(jget "$w/$name.sigs" "sigs.$i.principal"); p=${p#s:}
  re='^[a-z0-9-]{1,32}@choibot$'
  if [[ $p =~ $re ]]; then
    sig=$(jget "$w/$name.sigs" "sigs.$i.sig")
    printf '%s\n' "${sig#s:}" >"$w/$i.sig"
    case $good in *" $p "*) ;; *)
      if ssh-keygen -Y verify -f "$signers" -I "$p" -n "$NAMESPACE" -s "$w/$i.sig" <"$w/$name" >/dev/null 2>&1; then good="$good$p "; fi ;;
    esac
  fi
  i=$((i + 1))
done
n_good=$(printf '%s' "$good" | wc -w | tr -d ' ')
[ "$n_good" -ge "$need" ] || stop "The release index is not signed as the rule needs: $n_good good of $need needed. Nothing of the release was used."
say "The release index of release $version: $n_good good signatures, $need needed."

# The index's own checks.
[ "$(jget "$w/$name" v)" = n:2 ] || stop "The release index is not of form 2."
f=$(jget "$w/$name" file); f=${f#s:}
re="^choibot-$version-[0-9a-f]{12}-linux-$suffix\\.tar\\.gz\$"
[[ $f =~ $re ]] || stop "The release index names no archive of release $version for this chip ($arch)."
[ "$(jget "$w/$name" arch)" = "s:$arch" ] || stop "The release is for another chip; this Mac's Linux system is $arch."
[ "$(jget "$w/$name" os)" = "s:ubuntu-24.04" ] || stop "The release is not for Ubuntu 24.04."
size=$(jget "$w/$name" size); size=${size#n:}
case $size in '' | *[!0-9]*) stop "The release index has no size of its archive." ;; esac
sha=$(jget "$w/$name" sha256); sha=${sha#s:}
re='^[0-9a-f]{64}$'
[[ $sha =~ $re ]] || stop "The release index has no SHA-256 of its archive."
e=$(jget "$w/$name" expires); e=${e#s:}
re='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
[[ $e =~ $re ]] || stop "The release index has no end date."
[[ "$(date -u +%Y-%m-%dT%H:%M:%SZ)" < "$e" ]] || stop "The release index expired on $e. A new release comes with a new index."
[ "$(jget "$w/$name" hold)" != b:true ] || stop "The release is held: its publisher stopped it for now. Try again later."
rv=$(jget "$w/$name" revoke)
case $rv in none) rv='a:[]' ;; a:*) ;; *) stop "The release index has no valid list of withdrawn releases." ;; esac
list=$(printf '%s' "${rv#a:}" | tr -d '[] ')
case ",$list," in *",$version,"*) stop "The release $version is withdrawn by its index." ;; esac

# The release archive, checked by the size and the SHA-256 of the index.
tarf=$RELEASE_DIR/$f
if [ -f "$tarf" ] && [ "$(size_of "$tarf")" = "$size" ] && [ "$(sha_of "$tarf")" = "$sha" ]; then
  say "The release archive is here already."
else
  say "The release archive ($((size / 1048576)) MB)."
  fetch "$rel_url/$f" "$tarf" "$size" || stop "The release archive could not be downloaded ($rel_url/$f). Nothing of the release was used."
fi
[ "$(size_of "$tarf")" = "$size" ] || { rm -f -- "$tarf"; stop "The release archive is not the one of the index (size). Nothing of the release was used."; }
[ "$(sha_of "$tarf")" = "$sha" ] || { rm -f -- "$tarf"; stop "The release archive is not the one of the index (SHA-256). Nothing of the release was used."; }
say "The archive has the size and SHA-256 as the index says."
rm -rf -- "$w"

# The host command and the set-up files: app/deploy/local of the checked archive.
src=$RELEASE_DIR/local
rm -rf -- "$src" "$RELEASE_DIR/x"
if [ -n "$TEST_DIR" ]; then
  cp -R -- "$TEST_DIR" "$src" || stop "The test folder $TEST_DIR could not be read."
else
  mkdir -p "$RELEASE_DIR/x"
  tar -xzf "$tarf" -C "$RELEASE_DIR/x" app/deploy/local 2>/dev/null && [ -f "$RELEASE_DIR/x/app/deploy/local/mac/choibot" ] \
    || stop "Release $version has no Mac part (app/deploy/local/mac)." "The Mac needs a newer release of ChoiBot."
  mv -- "$RELEASE_DIR/x/app/deploy/local" "$src" && rm -rf -- "$RELEASE_DIR/x"
fi
# The picture of the launcher's icon: the Mac icon of the release (mac/app-icon.png, a round-cornered
# square on a clear background). An older release has none: then the console's own icon in the archive.
icon=$src/mac/app-icon.png
if [ ! -f "$icon" ]; then
  icon=${TEST_DIR%/}/../../src/app/apple-icon.png
  if [ -z "$TEST_DIR" ]; then
    mkdir -p "$RELEASE_DIR/x" && tar -xzf "$tarf" -C "$RELEASE_DIR/x" app/src/app/apple-icon.png 2>/dev/null
    icon=$RELEASE_DIR/x/app/src/app/apple-icon.png
  fi
fi
[ ! -f "$icon" ] || cp -- "$icon" "$BIN/choibot-icon.png"
rm -rf -- "$RELEASE_DIR/x"
for t in choibot choibot.yaml engine.lock make-launcher.sh com.choibot.vm.plist; do
  [ -f "$src/mac/$t" ] || stop "The release has no mac/$t."
  cp -- "$src/mac/$t" "$BIN/$t.new" && mv -f -- "$BIN/$t.new" "$BIN/$t" || stop "$BIN/$t could not be written."
done
chmod 0755 "$BIN/choibot" "$BIN/make-launcher.sh"
# The Mac window program, when the release has it (a release built with no window program has none,
# and the install goes on without it). make-launcher.sh below makes the window app from it. With no
# program in the release, an old one of an earlier install goes: the app is the launcher of today.
if [ -f "$src/mac/ChoiBot-window" ]; then
  cp -- "$src/mac/ChoiBot-window" "$BIN/ChoiBot-window.new" && mv -f -- "$BIN/ChoiBot-window.new" "$BIN/ChoiBot-window" \
    && chmod 0755 "$BIN/ChoiBot-window" || stop "$BIN/ChoiBot-window could not be written."
else
  rm -f -- "$BIN/ChoiBot-window"
fi
say "The host command: ~/.choibot/bin/choibot."

# The launcher ChoiBot.app (made on this Mac: no download, so no download mark).
bash "$BIN/make-launcher.sh" || say "The launcher ChoiBot.app could not be made. \"choibot open\" opens the page."

# The start at log-in: the Linux system starts again when you log in (with no browser window).
# macOS can show one notice for it: "Background Items Added".
mkdir -p "$HOME/Library/LaunchAgents"
sed "s|@HOME@|$HOME|g" "$BIN/com.choibot.vm.plist" >"$HOME/Library/LaunchAgents/com.choibot.vm.plist" \
  || stop "The start at log-in could not be written."
chmod 0644 "$HOME/Library/LaunchAgents/com.choibot.vm.plist"

# Steps 2 (the engine and the image) to 5: the host command.
exec "$BIN/choibot" start --install </dev/null
}

main "$@"
