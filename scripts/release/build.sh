#!/usr/bin/env bash
# scripts/release/build.sh — ONE release of the console, built by us, so the person's 2 GB server
# never builds. The format (v1) is the one that the updater of hosted ChoiBot reads.
#
#   scripts/release/build.sh --ref <commit> --out <new or empty folder>
#                            [--repo <choibot checkout>] [--notes-from <commit>]
#                            [--unmerged] [--keep]
#                            [--expires-days <n> --notes-file <file> --scan <export tool>]
#                            [--expires-days <n> --notes-of <the x86_64 index-v2.json>]   (aarch64)
#                            [--updater-from <checkout> --updater-commit <40 hex>]
#                            [--root-floor <n>] [--revoke <n[,n...]>] [--trust <signers file>]
#                            [--security]
#                            [--mac-window <file> --mac-window-sha256 <64 hex>]
#   scripts/release/build.sh --ref <commit> --print-version [--repo <checkout>] [--unmerged]
#
# It writes three files into --out, with the names of the machine's chip (release.mjs ARCHES):
#   x86_64:  choibot-<version>-<commit12>-linux-x64.tar.gz, index.json (v1), index-v2.json
#   aarch64: choibot-<version>-<commit12>-linux-arm64.tar.gz, index-arm64.json, index-v2-arm64.json
# (index v2 is the signed-index format with the root copy list; release.mjs index-v2). They are
# made in the work folder and go into --out together at the end; a build that fails leaves none
# of them there.
#   --ref         the commit to build. It must be on the first-parent line of origin/main (fetch
#                 first), and hold server/buildid.mjs (the build then records the commit).
#   --repo        the checkout that holds the commit (default: the one of this script).
#   --notes-from  the notes are the first-parent subjects after this commit (default: the last 20).
#   --unmerged    a proof of a commit that is not on main: channel "proof" (the updater installs
#                 only its own channel), and its number may be the number of a later main commit.
#   --keep        keep the work folder (it is printed).
#   --expires-days  a PUBLISHED release: it ends n days after its build (index.json `expires`; the
#                 updater refuses to download an index with no end). The format's rule: 90 days,
#                 and a new release at least every 60 days. It needs --notes-file and --scan, and a
#                 commit of main. Without it `expires` is null: a local release.
#   --notes-file  the notes, written for a person (release.mjs checkNotes: 1 to 5 lines, at most
#                 200 characters each, no "#<number>", no commit subject). With it the commit
#                 subjects are not used.
#   --scan        the public export's tool of the private repo (its scan-text): the notes get the
#                 hard checks of the public tree, with the private words of this machine. So a
#                 published release is cut on the machine that holds those words.
#   --notes-of    (aarch64 only, instead of --notes-file and --scan) the index-v2.json of the x86_64
#                 release of the same commit: its notes, which passed the scan in that build, are the
#                 notes of this one. Its version, commit and channel must be this build's, its arch
#                 x86_64, and it must have an end time. So an aarch64 machine with no private words
#                 can cut the second chip of a published release.
#   --updater-from, --updater-commit  (both or neither) the updater file of a hosted server,
#                 image/update/choibot-update of a second checkout, read at that exact commit and put
#                 into the tar at app/deploy/choibot-update (mode 0755). The commit id is pinned in
#                 index-v2.json. It must be a commit (not a tag) on origin/main of that checkout
#                 (fetch first; --unmerged skips this one check). A real x86_64 release always gives
#                 both; without them the file is not in the tar and index-v2.json has no updater
#                 field. Refused on aarch64: that updater runs on x86_64 only.
#   --root-floor  index-v2.json rootFloor: a whole number, 0 or more (default 0).
#   --revoke      index-v2.json rootRevoked: release numbers, 1 or more, strictly rising, no
#                 duplicate (default none).
#   --trust       a signers file for the trust block of index-v2.json; it is checked at once
#                 (release.mjs signers, and byte-equal to deploy/local/release-signers of this tree)
#                 before anything is downloaded or built.
#   --security    a release that fixes a security problem: index-v2.json security is true (default
#                 false). index.json always has false.
#   --mac-window, --mac-window-sha256  (both or neither) the Mac window program, built by the
#                 workflow release-mac-window.yaml (RUNBOOK, step 0), and its SHA-256 (64 lowercase
#                 hex). It is checked at once, before anything is downloaded or built: its SHA-256,
#                 and a universal Mac program of two slices, x86_64 and arm64 (the fat header). It
#                 goes into the tar at app/deploy/local/mac/ChoiBot-window (mode 0755). Without them
#                 the build goes on, with line B1 at its start and again at its end: on a Mac,
#                 ChoiBot then opens in the browser (the launcher of today).
#   --print-version  only the version that the commit gets, and its commit, on one line
#                 ("842 <commit>"); nothing is built (git, and node for a public tree, only).
#
# The version (release-format.md section 2): the first-parent count of the commit, or, in a
# public tree (the public export writes release-source.json at its root), the source commit's
# number from that file. The builder then refuses a commit whose first parent holds the same file
# (not an export) and a number that is not greater than the first parent's.
#
# Where: on Ubuntu 24.04, x86_64 or aarch64 (`uname -m`): the native packages build here for the
# servers of that chip, so the release is of the chip of the machine that builds it. The steps
# need the network (nodejs.org, github.com, the npm registry); the release then needs none. On a
# machine that runs other work, give it a scope of its own; its memory peak is then the scope's:
#   systemd-run --user --scope -p MemoryMax=6G -p CPUWeight=20 nice -n 10 bash -c \
#     'scripts/release/build.sh --ref <c> --out <d>; cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.peak'
#
# The pins (Node, its SHA-256, pnpm, gh, its SHA-256) are the ones of install.sh OF THE COMMIT, for
# the chip (NODE_SHA256_x64 and GH_SHA256_amd64, or NODE_SHA256_arm64 and GH_SHA256_arm64):
# a release runs the Node that its own install line would get. Downloads are cached in
# ~/.cache/choibot-release and checked against the pin each time.
set -euo pipefail
umask 022

say() { printf '%s\n' "$*"; }
die() { printf '✖ %s\n' "$*" >&2; exit 1; }
START=$SECONDS
step() { printf '\n→ %s (%ss)\n' "$*" "$((SECONDS - START))"; }

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REF= OUT= REPO= NOTES_FROM= UNMERGED=0 KEEP=0 PRINT=0 EXPIRES_DAYS= NOTES_FILE= SCAN= NOTES_OF=
UPDATER_FROM= UPDATER_COMMIT= ROOT_FLOOR=0 REVOKE= REVOKE_GIVEN=0 TRUST= SECURITY=0
MAC_WINDOW= MAC_WINDOW_SHA256=
while [ $# -gt 0 ]; do
  case $1 in
    --ref) REF=${2:?--ref <commit>}; shift 2 ;;
    --out) OUT=${2:?--out <folder>}; shift 2 ;;
    --repo) REPO=${2:?--repo <checkout>}; shift 2 ;;
    --notes-from) NOTES_FROM=${2:?--notes-from <commit>}; shift 2 ;;
    --unmerged) UNMERGED=1; shift ;;
    --keep) KEEP=1; shift ;;
    --print-version) PRINT=1; shift ;;
    --expires-days) EXPIRES_DAYS=${2:?--expires-days <n>}; shift 2 ;;
    --notes-file) NOTES_FILE=${2:?--notes-file <file>}; shift 2 ;;
    --scan) SCAN=${2:?--scan <export tool>}; shift 2 ;;
    --notes-of) NOTES_OF=${2:?--notes-of <the x86_64 index-v2.json>}; shift 2 ;;
    --updater-from) UPDATER_FROM=${2:?--updater-from <checkout>}; shift 2 ;;
    --updater-commit) UPDATER_COMMIT=${2:?--updater-commit <40 hex>}; shift 2 ;;
    --root-floor) ROOT_FLOOR=${2:?--root-floor <n>}; shift 2 ;;
    --revoke) [ $# -ge 2 ] || die "give --revoke <n[,n...]>"; REVOKE=$2; REVOKE_GIVEN=1; shift 2 ;;
    --trust) TRUST=${2:?--trust <signers file>}; shift 2 ;;
    --security) SECURITY=1; shift ;;
    --mac-window) MAC_WINDOW=${2:?--mac-window <file>}; shift 2 ;;
    --mac-window-sha256) MAC_WINDOW_SHA256=${2:?--mac-window-sha256 <64 hex>}; shift 2 ;;
    *) die "unknown argument: $1 (see the head of $0)" ;;
  esac
done
[ -n "$REF" ] || die "give --ref <commit>"
[ -n "$OUT" ] || [ "$PRINT" = 1 ] || die "give --out <folder>"
REPO=${REPO:-$(git -C "$HERE" rev-parse --show-toplevel)}
# --print-version: its one line goes to the first output; every other line to the second.
exec 3>&1
[ "$PRINT" = 0 ] || exec 1>&2

# The chip of this machine, and its names and pins (release.mjs ARCHES has the same names). No
# other chip: the release would hold native packages of a chip that no install takes.
MACHINE=$(uname -m)
case $MACHINE in
  x86_64) TAR_ARCH=x64 NODE_PIN=NODE_SHA256_x64 GH_ARCH=amd64 GH_PIN=GH_SHA256_amd64 INDEX=index.json INDEX_V2=index-v2.json ;;
  aarch64) TAR_ARCH=arm64 NODE_PIN=NODE_SHA256_arm64 GH_ARCH=arm64 GH_PIN=GH_SHA256_arm64 INDEX=index-arm64.json INDEX_V2=index-v2-arm64.json ;;
  *) [ "$PRINT" = 1 ] || die "a release is built on x86_64 or aarch64 (this machine: $MACHINE)" ;;
esac

# A published release, checked before anything is built: its end, its notes for a person, and
# their scan with the private words (a published release never carries raw commit subjects). On
# aarch64 the notes can be the ones of the x86_64 release of the commit (--notes-of): they passed
# that scan.
[ -z "$NOTES_OF" ] || [ -z "$NOTES_FILE$SCAN$NOTES_FROM" ] || die "give --notes-of, or --notes-file with --scan: not both (and no --notes-from)"
[ -z "$NOTES_OF" ] || [ "$MACHINE" = aarch64 ] || [ "$PRINT" = 1 ] || die "--notes-of is for an aarch64 release (the notes of the x86_64 release of its commit): on $MACHINE give --notes-file and --scan"
[ -z "$NOTES_OF" ] || [ -n "$EXPIRES_DAYS" ] || die "--notes-of is for a published release: give --expires-days too"
if [ -n "$EXPIRES_DAYS" ]; then
  [ -n "$NOTES_FILE" ] || [ -n "$NOTES_OF" ] || die "a published release (--expires-days) needs --notes-file: it never carries raw commit subjects"
  [ -n "$SCAN" ] || [ -n "$NOTES_OF" ] || die "a published release (--expires-days) needs --scan <the export tool>: its notes must pass the public tree's checks"
  [ "$UNMERGED" = 0 ] || die "a published release is a commit of main: not with --unmerged"
  [[ $EXPIRES_DAYS =~ ^[0-9]{1,3}$ ]] && [ "$EXPIRES_DAYS" -ge 1 ] && [ "$EXPIRES_DAYS" -le 400 ] || die "--expires-days is not a whole number from 1 to 400"
fi
[ -z "$NOTES_FILE" ] || [ -z "$NOTES_FROM" ] || die "give --notes-file or --notes-from, not both"
if [ -n "$NOTES_FILE" ] && [ "$PRINT" = 0 ]; then
  [ -f "$NOTES_FILE" ] || die "--notes-file $NOTES_FILE is not a file"
  command -v node > /dev/null || die "node is needed to check the notes"
  NOTES_LINES=$(node "$HERE/release.mjs" notes "$NOTES_FILE") || die "the notes are refused (the line above says why)"
  if [ -n "$SCAN" ]; then
    [ -f "$SCAN" ] || die "--scan $SCAN is not a file"
    node "$SCAN" scan-text --file "$NOTES_FILE" || die "the notes fail the public tree's checks (above): change them"
  else
    say "  the notes are not scanned (no --scan): a local release only"
  fi
fi

# The index v2 flags, checked before anything is downloaded or built.
[ -z "$UPDATER_FROM$UPDATER_COMMIT" ] || [ "$MACHINE" = x86_64 ] || [ "$PRINT" = 1 ] \
  || die "--updater-from is for an x86_64 release: the updater of a hosted server runs on x86_64 only (an $MACHINE release has no updater field)"
[ -z "$UPDATER_FROM" ] || [ -n "$UPDATER_COMMIT" ] || die "--updater-from needs --updater-commit <40 hex>"
[ -z "$UPDATER_COMMIT" ] || [ -n "$UPDATER_FROM" ] || die "--updater-commit needs --updater-from <checkout>"
# A published release with no updater field is permitted (no self-update), but it is named: here,
# and again as the last line of the build, so the person who cuts the release sees it.
UPDATER_WARNING=
if [ -n "$EXPIRES_DAYS" ] && [ -z "$UPDATER_FROM" ] && [ "$PRINT" = 0 ] && [ "$MACHINE" = x86_64 ]; then
  UPDATER_WARNING="warning: a published release without --updater-from: index-v2.json has no updater field, so no server updates its updater"
  printf '%s\n' "$UPDATER_WARNING" >&2
fi
# The Mac window program, checked before anything is downloaded or built. A release never waits for
# a Mac machine: with no program, line B1 here and again at the end, and the build goes on.
[ -z "$MAC_WINDOW" ] || [ -n "$MAC_WINDOW_SHA256" ] || die "--mac-window needs --mac-window-sha256 <64 lowercase hex>"
[ -z "$MAC_WINDOW_SHA256" ] || [ -n "$MAC_WINDOW" ] || die "--mac-window-sha256 needs --mac-window <file>"
MAC_WINDOW_WARNING=
if [ "$PRINT" = 0 ] && [ -z "$MAC_WINDOW" ]; then
  MAC_WINDOW_WARNING="warning: the archive has no Mac window program (no --mac-window): on a Mac, ChoiBot opens in the browser"
  printf '%s\n' "$MAC_WINDOW_WARNING" >&2
elif [ "$PRINT" = 0 ]; then
  [[ $MAC_WINDOW_SHA256 =~ ^[0-9a-f]{64}$ ]] || die "--mac-window-sha256 is not a SHA-256 (64 lowercase hex)"
  [ -f "$MAC_WINDOW" ] || die "--mac-window $MAC_WINDOW is not a file"
  MAC_GOT=$(sha256sum < "$MAC_WINDOW" | cut -d' ' -f1) || die "--mac-window $MAC_WINDOW cannot be read"
  [ "$MAC_GOT" = "$MAC_WINDOW_SHA256" ] \
    || die "--mac-window $MAC_WINDOW has the SHA-256 $MAC_GOT, not the one of --mac-window-sha256 ($MAC_WINDOW_SHA256)"
  # The fat header, big-endian: magic (bytes 0-3), the slice count (4-7), then one 20-byte entry per
  # slice, its cputype first (bytes 8-11 and 28-31). x86_64 is 0x01000007, arm64 is 0x0100000c.
  mac_hex() { local h; h=$(od -An -tx1 -j "$1" -N 4 -- "$MAC_WINDOW" | tr -d ' \n') || die "--mac-window $MAC_WINDOW cannot be read"; printf '%s' "${h:-none}"; }
  MAC_MAGIC=$(mac_hex 0)
  [ "$MAC_MAGIC" = cafebabe ] \
    || die "--mac-window $MAC_WINDOW is not a universal Mac program: its first 4 bytes are $MAC_MAGIC, not cafebabe"
  MAC_SLICES=$(mac_hex 4)
  [ "$MAC_SLICES" = 00000002 ] || die "--mac-window $MAC_WINDOW has not 2 slices (x86_64 and arm64): bytes 4-7 are $MAC_SLICES"
  MAC_CPU1=$(mac_hex 8) MAC_CPU2=$(mac_hex 28)
  [ "$MAC_CPU1 $MAC_CPU2" = "01000007 0100000c" ] || [ "$MAC_CPU1 $MAC_CPU2" = "0100000c 01000007" ] \
    || die "--mac-window $MAC_WINDOW is not of the two Mac chips: its cputypes are $MAC_CPU1 and $MAC_CPU2 (x86_64 is 01000007, arm64 is 0100000c)"
  say "  the Mac window program: $MAC_WINDOW, sha256 $MAC_WINDOW_SHA256 (x86_64 and arm64)"
fi
[[ $ROOT_FLOOR =~ ^(0|[1-9][0-9]{0,8})$ ]] || die "--root-floor is not a whole number (0 or more)"
if [ "$REVOKE_GIVEN" = 1 ]; then
  [[ $REVOKE != *$'\n'* ]] || die "--revoke holds a line break"
  LAST=0
  [[ $REVOKE =~ ^[^,]+(,[^,]+)*$ ]] || die "--revoke holds no release number, or an empty item (give n,n,n)"
  IFS=, read -ra REVOKE_ITEMS <<< "$REVOKE"
  for n in "${REVOKE_ITEMS[@]}"; do
    [[ $n =~ ^[1-9][0-9]{0,8}$ ]] || die "--revoke: '$n' is not a release number (a whole number, 1 or more)"
    [ "$n" -gt "$LAST" ] || die "--revoke: the numbers must rise, with no duplicate ($n comes after $LAST)"
    LAST=$n
  done
fi
if [ "$PRINT" = 0 ]; then
  if [ -n "$UPDATER_COMMIT" ]; then
    [[ $UPDATER_COMMIT =~ ^[0-9a-f]{40}$ ]] || die "--updater-commit is not a full commit id (40 lowercase hex)"
    # The id itself must be a commit: an annotated tag is not peeled (the index pins the id given).
    UPD_TYPE=$(git -C "$UPDATER_FROM" cat-file -t "$UPDATER_COMMIT" 2> /dev/null) || UPD_TYPE=
    [ "$UPD_TYPE" != tag ] \
      || die "--updater-commit ${UPDATER_COMMIT:0:12} is a tag of $UPDATER_FROM, not a commit: give the commit id (git rev-parse <tag>^{commit})"
    [ "$UPD_TYPE" = commit ] || die "--updater-commit ${UPDATER_COMMIT:0:12} is not a commit of $UPDATER_FROM"
    UPD_LINE=$(git -C "$UPDATER_FROM" ls-tree "$UPDATER_COMMIT" -- image/update/choibot-update 2> /dev/null)
    [[ $UPD_LINE == "100755 blob "* || $UPD_LINE == "100644 blob "* ]] \
      || die "commit ${UPDATER_COMMIT:0:12} of $UPDATER_FROM has no image/update/choibot-update as a plain file (mode 100755 or 100644)"
    # Every hosted server runs this file as root: it must be on the second checkout's main, as the
    # console commit must be on this one's. --unmerged (a proof build) skips only the ancestor check.
    UPD_MAIN=$(git -C "$UPDATER_FROM" rev-parse --verify --quiet refs/remotes/origin/main) \
      || die "$UPDATER_FROM has no origin/main: fetch it first (the updater commit must be on its main)"
    UPD_RC=0
    git -C "$UPDATER_FROM" merge-base --is-ancestor "$UPDATER_COMMIT" "$UPD_MAIN" || UPD_RC=$?
    if [ "$UPD_RC" = 0 ]; then
      say "  the updater commit ${UPDATER_COMMIT:0:12} is on origin/main of $UPDATER_FROM (${UPD_MAIN:0:12})"
    elif [ "$UPD_RC" != 1 ]; then
      die "the updater commit ${UPDATER_COMMIT:0:12} cannot be compared with origin/main of $UPDATER_FROM (git merge-base: exit $UPD_RC)"
    elif [ "$UNMERGED" = 1 ]; then
      say "  the updater commit ${UPDATER_COMMIT:0:12} is NOT on origin/main of $UPDATER_FROM (${UPD_MAIN:0:12}): a proof build (--unmerged)"
    else
      die "--updater-commit ${UPDATER_COMMIT:0:12} is not on origin/main of $UPDATER_FROM (${UPD_MAIN:0:12}): fetch, or merge it"
    fi
    # A later updater on main is named, not refused: the list of the later commits that change the
    # file, and a warning here and again as the last line of the build. --unmerged skips it too.
    if [ "$UNMERGED" = 0 ]; then
      UPD_LATER=$(git -C "$UPDATER_FROM" log --oneline "$UPDATER_COMMIT..$UPD_MAIN" -- image/update/choibot-update) \
        || die "the later commits of image/update/choibot-update on origin/main of $UPDATER_FROM cannot be listed (git log failed)"
      if [ -n "$UPD_LATER" ]; then
        say "  later commits on origin/main that change image/update/choibot-update (after ${UPDATER_COMMIT:0:12}):"
        while IFS= read -r l; do say "    $l"; done <<< "$UPD_LATER"
        LATER_WARNING="warning: origin/main of $UPDATER_FROM has later commits that change the updater (listed above); give the newest, or agree on the older one"
        printf '%s\n' "$LATER_WARNING" >&2
        UPDATER_WARNING=${UPDATER_WARNING:+$UPDATER_WARNING$'\n'}$LATER_WARNING
      else
        say "  no later commit on origin/main changes image/update/choibot-update"
      fi
    fi
  fi
  if [ -n "$TRUST" ]; then
    [ -f "$TRUST" ] || die "--trust $TRUST is not a file"
    command -v node > /dev/null || die "node is needed to check the signers file"
    node "$HERE/release.mjs" signers "$TRUST" > /dev/null || die "the signers file is refused (the line above says why)"
    cmp -s -- "$TRUST" "$HERE/../../deploy/local/release-signers" \
      || die "the --trust file is not byte-equal to deploy/local/release-signers of this tree"
  fi
fi

# ------------------------------------------------------------------ the machine and the commit

step "the commit"
COMMIT=$(git -C "$REPO" rev-parse --verify --quiet "$REF^{commit}") || die "$REF is not a commit in $REPO"
! git -C "$REPO" cat-file -e "$COMMIT:deploy/choibot-update" 2> /dev/null \
  || die "commit ${COMMIT:0:12} already has deploy/choibot-update: the updater of a release comes from --updater-from only"
! git -C "$REPO" cat-file -e "$COMMIT:deploy/local/mac/ChoiBot-window" 2> /dev/null \
  || die "commit ${COMMIT:0:12} already has deploy/local/mac/ChoiBot-window: the Mac window program of a release comes from --mac-window only"
git -C "$REPO" cat-file -e "$COMMIT:server/buildid.mjs" 2> /dev/null \
  || die "commit ${COMMIT:0:12} has no server/buildid.mjs: its build cannot record its commit (it is older than the version PR)"
MAIN=$(git -C "$REPO" rev-parse --verify --quiet refs/remotes/origin/main) || die "$REPO has no origin/main: fetch it first"
CHANNEL=test
git -C "$REPO" rev-list --first-parent "$MAIN" > "${TMPDIR:-/tmp}/choibot-release-main.$$"
if grep -qx "$COMMIT" "${TMPDIR:-/tmp}/choibot-release-main.$$"; then ON_MAIN=1; else ON_MAIN=0; fi
rm -f "${TMPDIR:-/tmp}/choibot-release-main.$$"
if [ "$ON_MAIN" = 1 ]; then
  say "  ${COMMIT:0:12} is on the first-parent line of origin/main (${MAIN:0:12})"
elif [ "$UNMERGED" = 1 ]; then
  CHANNEL=proof
  say "  ${COMMIT:0:12} is NOT on origin/main: a proof build, channel \"proof\" (never installed by the updater)"
else
  die "commit ${COMMIT:0:12} is not on the first-parent line of origin/main (${MAIN:0:12}): its number would not only go up. Merge it, fetch, or give --unmerged for a proof"
fi
if git -C "$REPO" cat-file -e "$COMMIT:release-source.json" 2> /dev/null; then
  # A public tree: the number of its source commit (release.mjs checks the form and the order).
  command -v node > /dev/null || die "node is needed to read release-source.json"
  SRC=$(mktemp -d "${TMPDIR:-/tmp}/choibot-release-source-XXXXXXXX")
  git -C "$REPO" show "$COMMIT:release-source.json" > "$SRC/source.json"
  SRC_ARGS=("$SRC/source.json")
  if PARENT=$(git -C "$REPO" rev-parse --verify --quiet "$COMMIT^1") && git -C "$REPO" cat-file -e "$PARENT:release-source.json" 2> /dev/null; then
    git -C "$REPO" show "$PARENT:release-source.json" > "$SRC/parent.json"
    SRC_ARGS+=("$SRC/parent.json")
  fi
  if ! out=$(node "$HERE/release.mjs" source "${SRC_ARGS[@]}"); then rm -rf -- "$SRC"; die "release-source.json of ${COMMIT:0:12} is refused (the line above says why)"; fi
  rm -rf -- "$SRC"
  VERSION=${out%% *}
  say "  a public tree: version $VERSION from release-source.json (source commit ${out#* })"
else
  VERSION=$(git -C "$REPO" rev-list --count --first-parent "$COMMIT")
fi
COMMIT_TIME=$(git -C "$REPO" log -1 --format=%ct "$COMMIT")
say "  version $VERSION, commit $COMMIT"
if [ "$PRINT" = 0 ]; then
  # The bounds of checkIndexV2 (release.mjs), refused here before anything is downloaded.
  [ "$ROOT_FLOOR" -le "$VERSION" ] || die "--root-floor $ROOT_FLOOR is above the version $VERSION"
  if [ "$REVOKE_GIVEN" = 1 ]; then
    [ "${#REVOKE_ITEMS[@]}" -le 64 ] || die "--revoke holds ${#REVOKE_ITEMS[@]} numbers (at most 64)"
    [ "$LAST" -lt "$VERSION" ] || die "--revoke: $LAST is not below the version $VERSION"
  fi
fi
if [ "$PRINT" = 1 ]; then printf '%s %s\n' "$VERSION" "$COMMIT" >&3; exit 0; fi
NAME=choibot-$VERSION-${COMMIT:0:12}-linux-$TAR_ARCH.tar.gz

if [ -n "$NOTES_OF" ]; then
  step "the notes of the x86_64 release ($NOTES_OF)"
  [ -f "$NOTES_OF" ] || die "--notes-of $NOTES_OF is not a file"
  command -v node > /dev/null || die "node is needed to read the x86_64 index"
  NOTES_LINES=$(node "$HERE/release.mjs" notes-of "$NOTES_OF" "$VERSION" "$COMMIT" "$CHANNEL") \
    || die "the x86_64 index is refused as the source of the notes (the line above says why)"
  say "  $(printf '%s\n' "$NOTES_LINES" | grep -c .) lines, the notes of the x86_64 release of ${COMMIT:0:12}"
fi

step "the machine"
say "  the chip $MACHINE: $NAME, $INDEX, $INDEX_V2"
# /etc/os-release is read in a subshell: it sets NAME and VERSION, which are the tar's name and the
# release's number here (in the script's own shell it replaced both: "24.04.4 LTS …", "Ubuntu").
OS=$(. /etc/os-release && printf '%s %s' "${ID:-}" "${VERSION_ID:-}")
OS_NAME=$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-unknown}")
[ "$OS" = "ubuntu 24.04" ] || die "a release is built on Ubuntu 24.04, the system of the servers (this one: $OS_NAME)"
for t in git curl tar gzip sha256sum find g++ make python3; do command -v "$t" > /dev/null || die "$t is missing"; done
# No pipe into a reader that stops early (grep -q, head): under pipefail the writer's SIGPIPE
# fails the whole pipe, also on a match. Each output goes into a variable or a file first.
[[ $(tar --version) == *"GNU tar"* ]] || die "GNU tar is needed (--sort, --hard-dereference)"

INSTALL=$(git -C "$REPO" show "$COMMIT:install.sh")
pin() { sed -n "/^$1=/{s/^$1=//p;q}" <<< "$INSTALL"; }
NODE_VERSION=$(pin NODE_VERSION) NODE_SHA=$(pin "$NODE_PIN") PNPM_VERSION=$(pin PNPM_VERSION) GH_VERSION=$(pin GH_VERSION) GH_SHA=$(pin "$GH_PIN")
for v in "$NODE_VERSION" "$PNPM_VERSION" "$GH_VERSION"; do [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "a version pin of install.sh is not a plain version: '$v'"; done
for h in "$NODE_SHA" "$GH_SHA"; do [[ $h =~ ^[0-9a-f]{64}$ ]] || die "a SHA-256 pin of install.sh is not 64 hex characters"; done
say "  pins of its install.sh: Node $NODE_VERSION, pnpm $PNPM_VERSION, gh $GH_VERSION ($NODE_PIN, $GH_PIN)"

if [ -e "$OUT" ] && [ -n "$(ls -A "$OUT")" ]; then die "$OUT is not empty"; fi
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

# The work folder: outside any git work tree (a build there must not see another repo's HEAD).
WORK=$(mktemp -d "${TMPDIR:-/tmp}/choibot-release-XXXXXXXX")
if [ "$KEEP" = 1 ]; then say "  work folder (kept): $WORK"; else trap 'rm -rf -- "$WORK"' EXIT; fi
! git -C "$WORK" rev-parse --is-inside-work-tree > /dev/null 2>&1 || die "the work folder $WORK is inside a git work tree"
STAGE=$WORK/stage
# The tar and the two index files are made here; they go into --out together at the end.
REL=$WORK/release
mkdir -p "$STAGE/app" "$STAGE/node" "$STAGE/gh" "$WORK/home" "$WORK/tmp" "$REL"
CACHE=${XDG_CACHE_HOME:-$HOME/.cache}/choibot-release
mkdir -p "$CACHE"

# fetch <url> <file in the cache> <sha256>: a cached file is checked again; a wrong one goes.
fetch() {
  local f=$CACHE/$2
  if [ ! -f "$f" ] || [ "$(sha256sum "$f" | cut -d' ' -f1)" != "$3" ]; then
    rm -f "$f"
    curl -fsSL --retry 2 --proto '=https' -o "$f.part" "$1" || die "the download of $1 failed"
    mv "$f.part" "$f"
  fi
  [ "$(sha256sum "$f" | cut -d' ' -f1)" = "$3" ] || { rm -f "$f"; die "$2 is not the file of the pin: its SHA-256 is wrong (deleted)"; }
}

# The build's own env: no caller's setting, the release's Node first, every cache in WORK. pnpm
# reads its store and its import method from the build's own .npmrc (pnpm prune takes no such
# option): files are copies, so the tar holds no link into a store. extend-node-path=false: the
# shims in node_modules/.bin set no NODE_PATH (pnpm puts folders of the work folder into it, which
# do not exist on a server and which any account there can make). Every step that can run Python
# under the stage (node-gyp of pnpm in pnpm install) runs with this env: Python writes no byte code
# (__pycache__) into node/, which a signer could not compare with a published file.
printf 'store-dir=%s\npackage-import-method=copy\nextend-node-path=false\n' "$WORK/pnpm-store" > "$WORK/home/.npmrc"
B=(env -i "HOME=$WORK/home" "PATH=$STAGE/node/bin:/usr/bin:/bin" LANG=C.UTF-8 "TMPDIR=$WORK/tmp" CI=1
  NEXT_TELEMETRY_DISABLED=1 "npm_config_cache=$WORK/npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
  PYTHONDONTWRITEBYTECODE=1)

# ------------------------------------------------------------------ the parts

step "Node $NODE_VERSION and pnpm $PNPM_VERSION"
fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$TAR_ARCH.tar.gz" "node-v$NODE_VERSION-linux-$TAR_ARCH.tar.gz" "$NODE_SHA"
tar -xzf "$CACHE/node-v$NODE_VERSION-linux-$TAR_ARCH.tar.gz" -C "$STAGE/node" --strip-components=1 --no-same-owner
[ "$("$STAGE/node/bin/node" -v)" = "v$NODE_VERSION" ] || die "node/bin/node is not Node $NODE_VERSION"
"${B[@]}" npm install --global --prefix "$STAGE/node" "pnpm@$PNPM_VERSION" > "$WORK/pnpm-install.log" 2>&1 \
  || { tail -20 "$WORK/pnpm-install.log"; die "pnpm $PNPM_VERSION could not be put into node/"; }
[ "$("${B[@]}" pnpm --version)" = "$PNPM_VERSION" ] || die "node/bin/pnpm is not pnpm $PNPM_VERSION"

step "gh $GH_VERSION"
fetch "https://github.com/cli/cli/releases/download/v$GH_VERSION/gh_${GH_VERSION}_linux_$GH_ARCH.tar.gz" "gh_${GH_VERSION}_linux_$GH_ARCH.tar.gz" "$GH_SHA"
tar -xzf "$CACHE/gh_${GH_VERSION}_linux_$GH_ARCH.tar.gz" -C "$STAGE/gh" --strip-components=1 --no-same-owner
[[ $("$STAGE/gh/bin/gh" --version) == "gh version $GH_VERSION "* ]] || die "gh/bin/gh is not gh $GH_VERSION"

step "the console at ${COMMIT:0:12} (git archive)"
git -C "$REPO" archive --format=tar "$COMMIT" | tar -x -C "$STAGE/app"
[ "$(tr -d '\n' < "$STAGE/app/server/release-commit.txt")" = "$COMMIT" ] || die "git archive did not write the commit into server/release-commit.txt"
if [ -n "$MAC_WINDOW" ]; then
  # The Mac window program into the stage (checked at the start): a plain file of mode 0755, whatever
  # the umask (the chmod -R below keeps it).
  MAC_TO=$STAGE/app/deploy/local/mac/ChoiBot-window
  [ ! -e "$MAC_TO" ] && [ ! -L "$MAC_TO" ] || die "the console commit already has app/deploy/local/mac/ChoiBot-window: the program comes from --mac-window only"
  install -D -m 0755 -- "$MAC_WINDOW" "$MAC_TO"
  say "  the Mac window program: app/deploy/local/mac/ChoiBot-window"
fi

step "its packages (pnpm install --frozen-lockfile)"
(cd "$STAGE/app" && "${B[@]}" pnpm install --frozen-lockfile > "$WORK/install.log" 2>&1) \
  || { tail -30 "$WORK/install.log"; die "pnpm install failed (the whole log: $WORK/install.log, with --keep)"; }

step "the build (next build, CHOIBOT_BUILD_COMMIT=${COMMIT:0:12})"
# Next's own type check is off, as in the build of an install (server/buildcheck.mjs): the type
# check of a commit is the pull request's.
(cd "$STAGE/app" && "${B[@]}" "CHOIBOT_BUILD_COMMIT=$COMMIT" CHOIBOT_BUILD_NO_CHECK=1 pnpm build > "$WORK/build.log" 2>&1) \
  || { tail -30 "$WORK/build.log"; die "the build failed"; }
[ "$(cat "$STAGE/app/.next/BUILD_ID")" = "$COMMIT" ] || die ".next/BUILD_ID is not the commit"
rm -rf "$STAGE/app/.next/cache"
# `next build` can rewrite these two files of the checkout: the release ships the commit's own.
git -C "$REPO" archive --format=tar "$COMMIT" next-env.d.ts tsconfig.json | tar -x -C "$STAGE/app"

step "only the production packages (pnpm prune --prod)"
(cd "$STAGE/app" && "${B[@]}" pnpm prune --prod > "$WORK/prune.log" 2>&1) \
  || { tail -30 "$WORK/prune.log"; die "pnpm prune --prod failed"; }
[ -x "$STAGE/app/node_modules/.bin/tsx" ] || die "tsx is not in the production packages: the console cannot start"

step "the build's leftovers (pnpm's state, node-gyp's files, Next's paths of the work folder)"
"$STAGE/node/bin/node" "$HERE/release.mjs" clean "$STAGE"

# ------------------------------------------------------------------ release.json, the tree, the tar

if [ -n "$UPDATER_COMMIT" ]; then
  step "the updater (choibot-update at ${UPDATER_COMMIT:0:12})"
  [ ! -e "$STAGE/app/deploy/choibot-update" ] && [ ! -L "$STAGE/app/deploy/choibot-update" ] || die "the console commit already has app/deploy/choibot-update: the updater comes from --updater-from only"
  mkdir -p "$STAGE/app/deploy"
  git -C "$UPDATER_FROM" cat-file blob "$UPDATER_COMMIT:image/update/choibot-update" > "$STAGE/app/deploy/choibot-update" || die "the updater could not be read at ${UPDATER_COMMIT:0:12}"
  # An explicit mode: a regular file, 0755, whatever the umask. (The chmod -R below keeps it.)
  chmod 0755 "$STAGE/app/deploy/choibot-update"
fi

step "release.json and the entry rules"
SUDOERS=$WORK/sudoers.txt
(cd "$STAGE/app" && "${B[@]}" node_modules/.bin/tsx -e \
  'import { STRONG_DEFAULTS, sudoersText } from "./bin/lib/strong.ts"; process.stdout.write(sudoersText("choibot", STRONG_DEFAULTS));' > "$SUDOERS") \
  || die "the sudoers text of strong-setup could not be rendered"
if [ -n "$NOTES_FILE" ] || [ -n "$NOTES_OF" ]; then
  printf '%s\n' "$NOTES_LINES" > "$WORK/notes.txt"
elif [ -n "$NOTES_FROM" ]; then
  FROM=$(git -C "$REPO" rev-parse --verify --quiet "$NOTES_FROM^{commit}") || die "--notes-from $NOTES_FROM is not a commit"
  git -C "$REPO" log --first-parent --format=%s "$FROM..$COMMIT" > "$WORK/notes.txt"
else
  git -C "$REPO" log --first-parent --format=%s -n 20 "$COMMIT" > "$WORK/notes.txt"
fi
BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EXPIRES=
[ -z "$EXPIRES_DAYS" ] || EXPIRES=$("$STAGE/node/bin/node" "$HERE/release.mjs" expires "$BUILT_AT" "$EXPIRES_DAYS") || die "the end time could not be made"
FACTS=$WORK/facts.json
"$STAGE/node/bin/node" -e '
  const [facts, notes, sudoers, ...v] = process.argv.slice(1);
  const fs = require("node:fs");
  const [version, commit, channel, builtAt, node, pnpm, gh, arch, file, expires] = v;
  fs.writeFileSync(facts, JSON.stringify({ version: Number(version), commit, channel, builtAt, node, pnpm, gh, arch, file, expires: expires || null,
    notes: fs.readFileSync(notes, "utf8").split("\n").filter((l) => l.trim() !== ""), sudoers: fs.readFileSync(sudoers, "utf8") }));
' "$FACTS" "$WORK/notes.txt" "$SUDOERS" "$VERSION" "$COMMIT" "$CHANNEL" "$BUILT_AT" "$NODE_VERSION" "$PNPM_VERSION" "$GH_VERSION" "$MACHINE" "$NAME" "$EXPIRES"
"$STAGE/node/bin/node" "$HERE/release.mjs" release-json "$STAGE" "$FACTS"
# Modes: folders 0755, files 0644 or 0755, no setuid, setgid or sticky bit.
chmod -R u+rwX,go+rX,go-w,ug-s,-t "$STAGE"
"$STAGE/node/bin/node" "$HERE/release.mjs" check "$STAGE"
# No file of the tar names the work folder (any account of a server can make a folder of its name
# in /tmp), and no .bin shim sets NODE_PATH. A build that has one stops here.
"$STAGE/node/bin/node" "$HERE/release.mjs" no-build-path "$STAGE" "$WORK"
# No Python byte code in node/ or gh/: a signer compares each of their bytes with the Node and gh
# archives and the pnpm package of the pins, and no published file gives the bytes of a .pyc. The
# env above prevents it; a build that has one all the same stops here (nothing is removed).
no_bytecode() {  # <folder>...
  local first
  first=$(find "$@" \( -name __pycache__ -o -name '*.pyc' \) -print -quit) \
    || die "node/ and gh/ could not be searched for Python byte code"
  [ -z "$first" ] || die "the root copy holds Python byte code: $first (no published file gives its bytes)"
}
no_bytecode "$STAGE/node" "$STAGE/gh"

step "the tar ($NAME)"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$COMMIT_TIME" --hard-dereference --format=gnu \
  -C "$STAGE" -cf - app node gh | gzip -n -6 > "$REL/$NAME.part"
mv "$REL/$NAME.part" "$REL/$NAME"
# The tar itself, read back (a broken gzip or tar stops here): only app/, node/ and gh/, no "..",
# no hard link, no other type than a file, a folder or a link.
tar -tvzf "$REL/$NAME" > "$WORK/list.txt" || die "the tar cannot be read back"
tar -tzf "$REL/$NAME" > "$WORK/names.txt" || die "the tar cannot be read back"
bad=$(awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d" && t != "l" && n++ < 3) print "type " t ": " $0 }' "$WORK/list.txt")
[ -z "$bad" ] || die "the tar has an entry of another type: $bad"
bad=$(awk '!/^(app|node|gh)(\/|$)/ && n++ < 3' "$WORK/names.txt")
[ -z "$bad" ] || die "the tar has a name out of app/, node/, gh/: $bad"
bad=$(awk '/(^|\/)\.\.(\/|$)/ && n++ < 3' "$WORK/names.txt")
[ -z "$bad" ] || die "the tar has a name with \"..\": $bad"
bad=$(sort "$WORK/names.txt" | uniq -d | awk 'n++ < 3')
[ -z "$bad" ] || die "the tar has two entries with one name: $bad"
# The caps of the updater (release-format.md section 3): 400000 entries, 4 GiB extracted.
ENTRIES=$(wc -l < "$WORK/names.txt")
EXTRACTED=$(awk '{ s += $3 } END { printf "%d", s }' "$WORK/list.txt")
[ "$ENTRIES" -le 400000 ] || die "the tar has $ENTRIES entries (the cap: 400000)"
[ "$EXTRACTED" -le 4294967296 ] || die "the tar holds $EXTRACTED bytes (the cap: 4 GiB)"
for f in app/server/release-commit.txt node/bin/node gh/bin/gh; do grep -qx "$f" "$WORK/names.txt" || die "the tar has no $f"; done
if [ -n "$MAC_WINDOW" ]; then
  # The Mac window program, read back from the tar: there, a plain file of mode 0755, with the bytes
  # of --mac-window-sha256.
  grep -qx app/deploy/local/mac/ChoiBot-window "$WORK/names.txt" || die "the tar has no app/deploy/local/mac/ChoiBot-window (--mac-window)"
  MAC_MODE=$(awk '$6 == "app/deploy/local/mac/ChoiBot-window" { print $1 }' "$WORK/list.txt")
  [ "$MAC_MODE" = -rwxr-xr-x ] || die "app/deploy/local/mac/ChoiBot-window in the tar is not a file of mode 0755 ($MAC_MODE)"
  MAC_GOT=$(tar -xzOf "$REL/$NAME" app/deploy/local/mac/ChoiBot-window | sha256sum | cut -d' ' -f1) \
    || die "app/deploy/local/mac/ChoiBot-window cannot be read back from the tar"
  [ "$MAC_GOT" = "$MAC_WINDOW_SHA256" ] \
    || die "app/deploy/local/mac/ChoiBot-window in the tar has the SHA-256 $MAC_GOT, not $MAC_WINDOW_SHA256 (--mac-window-sha256)"
fi

step "$INDEX"
"$STAGE/node/bin/node" "$HERE/release.mjs" index "$REL" "$FACTS" "$STAGE"

step "$INDEX_V2"
V2=(--root-floor "$ROOT_FLOOR")
[ -z "$REVOKE" ] || V2+=(--revoke "$REVOKE")
[ -z "$UPDATER_COMMIT" ] || V2+=(--updater-commit "$UPDATER_COMMIT")
[ -z "$TRUST" ] || V2+=(--trust "$TRUST")
[ "$SECURITY" = 0 ] || V2+=(--security)
"$STAGE/node/bin/node" "$HERE/release.mjs" index-v2 "$REL" "$FACTS" "$STAGE" "${V2[@]}"

# No half release: the three files go into the output folder together, or none of them goes. First
# each one to a temp name there (a copy when the work folder is on another file system), then a
# rename of each. On a failure, what came into the output folder goes again.
publish_release() {  # <from folder> <output folder> <tar name>
  local f made=() moved=()
  for f in "$3" "$INDEX" "$INDEX_V2"; do
    [ -f "$1/$f" ] || die "the release has no $f: --out gets none of the three"
  done
  for f in "$3" "$INDEX" "$INDEX_V2"; do
    if mv -T -- "$1/$f" "$2/.$f.part"; then made+=("$2/.$f.part"); else
      # Also its own temp file, when the failed move left one (a copy that stopped half way).
      rm -f -- "${made[@]}"; [ -d "$2/.$f.part" ] || rm -f -- "$2/.$f.part"
      die "the release could not be moved into $2: --out gets none of the three"
    fi
  done
  for f in "$3" "$INDEX" "$INDEX_V2"; do
    if mv -T -- "$2/.$f.part" "$2/$f"; then moved+=("$2/$f"); else
      rm -f -- "${made[@]}" "${moved[@]}"
      die "the release could not be moved into $2: --out gets none of the three"
    fi
  done
}
step "the three files into the output folder, together"
publish_release "$REL" "$OUT" "$NAME"

SIZE=$(stat -c %s "$OUT/$NAME")
say ""
say "✔ The release is ready: $OUT"
say "  $NAME: $SIZE bytes ($((SIZE / 1048576)) MiB), sha256 $(sha256sum "$OUT/$NAME" | cut -d' ' -f1)"
say "  $ENTRIES entries, $EXTRACTED bytes ($((EXTRACTED / 1048576)) MiB) extracted"
say "  version $VERSION, commit $COMMIT, channel $CHANNEL, chip $MACHINE; $((SECONDS - START)) s"
if [ -n "$EXPIRES" ]; then say "  a release to publish: it ends $EXPIRES"; else say "  a local release: no end time (the updater does not download it)"; fi
[ -z "$MAC_WINDOW" ] || say "  the Mac window program: app/deploy/local/mac/ChoiBot-window, sha256 $MAC_WINDOW_SHA256"
[ -z "$MAC_WINDOW_WARNING" ] || printf '%s\n' "$MAC_WINDOW_WARNING" >&2
[ -z "$UPDATER_WARNING" ] || printf '%s\n' "$UPDATER_WARNING" >&2
