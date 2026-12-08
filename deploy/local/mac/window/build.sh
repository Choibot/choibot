#!/bin/bash
# build.sh: builds the Mac window program of ChoiBot (ChoiBot.swift + LinkRule.swift), one file
# for the two Mac chips (arm64 and x86_64, macOS 14 or newer).
#
#   bash deploy/local/mac/window/build.sh <out file>
#
# It runs on a Mac with the Xcode tools (swiftc, lipo), as the workflow release-mac-window.yaml
# does. The steps:
# 1. the test of the link rule (LinkRule.swift + LinkRuleTest.swift) is built and runs;
# 2. the program is built for arm64 and for x86_64, and lipo makes one file of the two;
# 3. the file must hold the two chips, and `<file> --check` must print "ChoiBot window 2";
# 4. the file goes to <out file> (mode 0755), and the last line is "sha256 <64 hex>".
# A step that fails ends the script with 1 and one line on stderr.
#
# Written for the Mac's own bash (3.2).

set -u
umask 022
export LC_ALL=C

fail() {
  printf '✖ %s\n' "$1" >&2
  exit 1
}

say() {
  printf '  %s\n' "$1"
}

[ "$#" = 1 ] && [ -n "$1" ] || fail "usage: bash deploy/local/mac/window/build.sh <out file>"
OUT=$1

# The folder of this script: the Swift files are next to it.
HERE=$(cd "$(dirname "$0")" && pwd) || fail "the folder of build.sh cannot be read"
for f in ChoiBot.swift LinkRule.swift LinkRuleTest.swift; do
  [ -f "$HERE/$f" ] || fail "$HERE/$f is not there"
done

# The tools: the Xcode tools (or the Command Line Tools) of the Mac.
for t in swiftc lipo xcrun shasum; do
  command -v "$t" >/dev/null 2>&1 || fail "$t is not on this Mac: the build needs the Xcode tools"
done
SDK=$(xcrun --sdk macosx --show-sdk-path 2>/dev/null)
[ -n "$SDK" ] && [ -d "$SDK" ] || fail "xcrun finds no macOS SDK"
say "$(swiftc --version 2>&1 | sed -n 1p)"
say "SDK: $SDK"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/choibot-window.XXXXXX") || fail "no temporary folder"
trap 'rm -rf -- "$WORK"' EXIT

# 1. The test of the link rule, for this Mac's own chip.
say "the link rule test"
swiftc -parse-as-library -swift-version 5 -sdk "$SDK" \
  "$HERE/LinkRule.swift" "$HERE/LinkRuleTest.swift" -o "$WORK/link-rule-test" \
  || fail "the link rule test does not compile"
"$WORK/link-rule-test" || fail "the link rule test failed"

# 2. The program for each chip, then one file of the two.
for arch in arm64 x86_64; do
  say "the program for $arch"
  swiftc -parse-as-library -swift-version 5 -O -sdk "$SDK" -target "$arch-apple-macos14" \
    "$HERE/ChoiBot.swift" "$HERE/LinkRule.swift" -o "$WORK/ChoiBot-$arch" \
    || fail "the program for $arch does not compile"
done
lipo -create "$WORK/ChoiBot-arm64" "$WORK/ChoiBot-x86_64" -output "$WORK/ChoiBot" \
  || fail "lipo cannot make one file of the two programs"

# 3. The checks: the two chips, then the program check (as make-launcher.sh runs it on a Mac).
ARCHS=$(lipo -archs "$WORK/ChoiBot") || fail "lipo cannot read the program"
say "chips: $ARCHS"
case " $ARCHS " in
  *" x86_64 "*) ;;
  *) fail "the program has no x86_64 part (lipo: $ARCHS)" ;;
esac
case " $ARCHS " in
  *" arm64 "*) ;;
  *) fail "the program has no arm64 part (lipo: $ARCHS)" ;;
esac

# A Mac has no tool that stops a command after a time: the check runs in the background, and
# this loop stops it after 10 s.
"$WORK/ChoiBot" --check </dev/null >"$WORK/check.out" 2>"$WORK/check.err" &
chk_pid=$!
chk_end=$((SECONDS + 10))
while kill -0 "$chk_pid" 2>/dev/null; do
  if [ "$SECONDS" -ge "$chk_end" ]; then
    kill -9 "$chk_pid" 2>/dev/null
    break
  fi
  sleep 1
done
wait "$chk_pid"
chk_rc=$?
[ "$chk_rc" = 0 ] || fail "the program check ended with $chk_rc: $(sed -n 1p "$WORK/check.err")"
[ "$(cat "$WORK/check.out")" = "ChoiBot window 2" ] || fail "the program check did not print \"ChoiBot window 2\""
say "the program check: ChoiBot window 2"

# 4. The program in its place, and its SHA-256 as the last line.
cp -- "$WORK/ChoiBot" "$OUT" || fail "the program cannot be written to $OUT"
chmod 0755 "$OUT" || fail "chmod 0755 $OUT failed"
SUM=$(shasum -a 256 "$OUT" | awk '{ print $1 }')
[ "${#SUM}" = 64 ] || fail "shasum gives no SHA-256 for $OUT"
case $SUM in
  *[!0-9a-f]*) fail "shasum gives no SHA-256 for $OUT" ;;
esac
printf 'sha256 %s\n' "$SUM"
