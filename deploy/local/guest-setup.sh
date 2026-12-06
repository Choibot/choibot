#!/bin/bash
# guest-setup.sh: the guest set-up of ChoiBot's local app (the spec of the local app, part 4.1).
#
# The engine (Lima on a Mac, WSL2 on Windows) starts the unchanged Ubuntu 24.04 image of its maker.
# The host tool copies this folder into the guest (owned by root) and runs this script as root. It
# makes the guest a ChoiBot computer, with strong protection on before any agent runs. Each step
# checks first and changes only what is not as it must be: the script can run again (a repair, a
# cut run). A data disk of a former guest is not taken over yet: the script stops on it in step 1.
#
#   guest-setup.sh --engine lima|wsl --release-index <https address of the release index>
#                  [--port <n>] [--claim-hash <sha256>] [--data-disk <folder>] [--dry-run]
#
#   --engine         lima (a Mac: the edition local-mac) or wsl (Windows: the edition local-windows).
#   --release-index  the signed index of the release to install (index-v2.json of a release).
#   --port           the console's port in the guest. The host tool forwards the computer's
#                    localhost:<port> to it. Default 3100.
#   --claim-hash     the SHA-256 (64 hex) of the claim value of the first start. The host tool keeps
#                    the value; the guest gets only its hash (/etc/choibot/first-start.json).
#   --data-disk      Mac only: the folder where Lima mounts the data disk (under /mnt). The homes,
#                    the agents' homes, the workspace and the updater's state live on it.
#   --dry-run        changes nothing. It checks what it can (also the release: its signatures, its
#                    size and SHA-256), and prints each step and what it would change.
#
# The files next to this script: wsl.conf (/etc/wsl.conf of a Windows guest), chrony-local.conf
# (the clock rule), release-signers (the keys that sign a release index, and how many must sign).
#
# Nothing of a release runs before its check: the signatures of its index (ssh-keygen -Y verify;
# at least 2 signers of the signers file), then the archive's size and SHA-256 from the index.
# No secret comes in: the claim value of the first start comes as its SHA-256.
#
# Exit codes: 0 done; 1 stopped (one line says why); 2 a wrong option; 3 WSL must restart the guest
# (systemd is not process 1 yet), then run this again; 4 done, but the first start was refused (the
# line says why; `choibot pair` then gives the code of the first device).

NAME=ChoiBot
STEPS=17

# The fixed account numbers: the same on each guest (the owners of the files on a data disk).
CONSOLE_USER=choibot        CONSOLE_NUM=1950   # the console; its own group has the same number
AGENT_USER=choibot-agent    AGENT_NUM=1951     # the agents
CHIEF_USER=choibot-chief    CHIEF_NUM=1952     # the second account
SHARED_GROUP=choibot-shared SHARED_NUM=1953    # the group of the folders that they share

BASE=/opt/choibot                      # the install (CHOIBOT_HOME): app, node, gh, console.env
ENVF=$BASE/console.env                 # the console's settings
WORKSPACE=/srv/choibot/workspace       # the projects of the agents (strong-setup refuses one in a home)
ETC=/etc/choibot
SIGNERS=$ETC/release-signers           # root's: the console's account and the agents cannot change it
EDITION_FILE=$ETC/edition
FIRST_START=$ETC/first-start.json
STATE=/var/lib/choibot-local           # root's: the checked release and the marks of the done steps
NAMESPACE=choibot-release              # the signature namespace of a release index
MIN_SIGNATURES=2                       # the hosted updater's rule: never fewer than 2 signers
LOG=/var/log/choibot-guest-setup.log

umask 022
set -u

# ---- output ---------------------------------------------------------------------------------------
N=0
NL=$'\n'
step() { N=$((N + 1)); printf '[%d/%d] %s\n' "$N" "$STEPS" "$1"; }
say() { printf '  %s\n' "$*"; }
would() { say "would $*"; }
warn() { printf '  ! %s\n' "$*"; }
# One clear line on stderr (the first starts with ✖), then the end. Nothing more of the list runs.
stop() {
  printf '✖ %s\n' "$1" >&2
  shift
  for l in "$@"; do printf '  %s\n' "$l" >&2; done
  exit 1
}
bad() { printf '✖ %s\n' "$1" >&2; printf '  guest-setup.sh --help shows the options.\n' >&2; exit 2; }
usage() { sed -n '9,21p' "$0" | sed 's/^# \{0,1\}//'; }

# ---- options --------------------------------------------------------------------------------------
ENGINE='' INDEX_URL='' PORT=3100 CLAIM='' DISK='' DRY=0
while [ $# -gt 0 ]; do
  case $1 in
    --engine | --release-index | --port | --claim-hash | --data-disk)
      [ $# -ge 2 ] || bad "$1 needs a value."
      case $1 in
        --engine) ENGINE=$2 ;;
        --release-index) INDEX_URL=$2 ;;
        --port) PORT=$2 ;;
        --claim-hash) CLAIM=$2 ;;
        --data-disk) DISK=$2 ;;
      esac
      shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) bad "Unknown option: $1" ;;
  esac
done
case $ENGINE in lima | wsl) ;; *) bad "--engine is lima or wsl." ;; esac
[[ $INDEX_URL =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~%+-]+)*/[A-Za-z0-9._-]+\.json$ ]] \
  || bad "--release-index is an https address of a release index (a .json file)."
if ! [[ $PORT =~ ^[0-9]{4,5}$ ]] || [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
  bad "--port is a number from 1024 to 65535."
fi
[ -z "$CLAIM" ] || [[ $CLAIM =~ ^[0-9a-f]{64}$ ]] || bad "--claim-hash is a SHA-256: 64 characters 0-9 and a-f."
if [ -n "$DISK" ]; then
  [ "$ENGINE" = lima ] || bad "--data-disk is for --engine lima (a Mac). A Windows guest keeps its data on its one disk."
  case $DISK in /*) ;; *) bad "--data-disk is a full path (it starts with /)." ;; esac
  [[ $DISK =~ ^/mnt(/[A-Za-z0-9_][A-Za-z0-9._-]*)+$ ]] || bad "--data-disk is a folder under /mnt (Lima mounts its disks there)."
fi
case $ENGINE in lima) EDITION=local-mac ;; wsl) EDITION=local-windows ;; esac

# ---- root, or a dry run ---------------------------------------------------------------------------
# A real run is root's, with a fixed PATH. A dry run of another account (the tests) may read a
# made-up root folder (CHOIBOT_TEST_ROOT) and put a stand-in curl first on the PATH
# (CHOIBOT_TEST_BIN). Root never reads them.
TEST=0 TROOT=''
if [ "$(id -u)" = 0 ]; then
  PATH=/usr/sbin:/usr/bin:/sbin:/bin
  unset CHOIBOT_TEST_ROOT CHOIBOT_TEST_BIN
elif [ "$DRY" = 1 ]; then
  TEST=1
  TROOT=${CHOIBOT_TEST_ROOT:-}
  [ -z "${CHOIBOT_TEST_BIN:-}" ] || PATH=$CHOIBOT_TEST_BIN:$PATH
fi
export PATH LANG=C.UTF-8 LC_ALL=C.UTF-8
# The path of a system file as this run reads it: the made-up root of a test, else itself.
R() { printf '%s%s' "$TROOT" "$1"; }
if [ "$DRY" = 1 ]; then LOG=/dev/null; fi

WORK=''
# HALT=1: an end with an error stops the console first. It is 1 from the services step until the
# strong-done mark (the console can run with no strong protection), and when the WSL settings are
# not in force.
HALT=0
# The console off: linger off for its account, and its service manager stopped. 0 when both passed.
OFF_CMDS="loginctl disable-linger $CONSOLE_USER; systemctl stop user@$CONSOLE_NUM.service"
console_off() {
  co_rc=0
  loginctl disable-linger "$CONSOLE_USER" >>"$LOG" 2>&1 || co_rc=1
  systemctl stop "user@$CONSOLE_NUM.service" >>"$LOG" 2>&1 || co_rc=1
  return "$co_rc"
}
cleanup() {
  c_rc=$?
  if [ "$c_rc" != 0 ] && [ "$HALT" = 1 ]; then
    if [ "$DRY" = 1 ]; then
      would "stop the console at this end: linger off for $CONSOLE_USER, user@$CONSOLE_NUM.service stopped"
    elif console_off; then
      printf '  The console is stopped (linger off for %s). It starts again at the end of a full run of this set-up.\n' "$CONSOLE_USER" >&2
    else
      printf '  ! The console could not be stopped. As root: %s\n' "$OFF_CMDS" >&2
    fi
  fi
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then rm -rf -- "$WORK"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# A change of the guest. A dry run prints it; a real run does it, and stops when it fails.
act() {
  a_what=$1
  shift
  if [ "$DRY" = 1 ]; then would "$a_what"; return 0; fi
  say "$a_what"
  "$@" >>"$LOG" 2>&1 || stop "Could not $a_what." "The log: $LOG"
}

# A command as the console's account, with a clean environment of its own.
as_console() {
  runuser -u "$CONSOLE_USER" -- env -i HOME="/home/$CONSOLE_USER" USER="$CONSOLE_USER" LOGNAME="$CONSOLE_USER" \
    SHELL=/bin/bash LANG=C.UTF-8 PATH="/home/$CONSOLE_USER/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    XDG_RUNTIME_DIR="/run/user/$CONSOLE_NUM" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$CONSOLE_NUM/bus" "$@"
}

# Accounts and groups, by name or by number: the made-up files of a test, else the system's own.
pw_get() {
  if [ -n "$TROOT" ]; then
    awk -F: -v k="$1" '$1 == k || $3 == k { print; exit }' "$TROOT/etc/passwd" 2>/dev/null
  else getent passwd "$1"; fi
}
gr_get() {
  if [ -n "$TROOT" ]; then
    awk -F: -v k="$1" '$1 == k || $3 == k { print; exit }' "$TROOT/etc/group" 2>/dev/null
  else getent group "$1"; fi
}

# A value of the console's settings (the last one; quotes off). The file is choibot's: root reads it
# as choibot, so a link or a pipe in its place makes root read no other file and wait no longer than 5 s.
env_value() {
  if [ "$TEST" = 0 ] && pw_get "$CONSOLE_USER" >/dev/null; then
    as_console timeout 5 sed -n "s/^$1=//p" "$ENVF" 2>/dev/null
  else
    sed -n "s/^$1=//p" "$(R "$ENVF")" 2>/dev/null
  fi | tail -n 1 | sed "s/^[\"']//; s/[\"']\$//"
}
# Sets KEY=VALUE in the console's settings, as the console's account. 0: changed (or would be).
set_env() {
  [ "$(env_value "$1")" != "$2" ] || return 1
  if [ "$DRY" = 1 ]; then would "set $1=$2 in $ENVF"; return 0; fi
  say "set $1=$2 in $ENVF"
  # shellcheck disable=SC2016 # the inner shell expands them
  as_console sh -c 'umask 077; t="$1.new-$$"; { grep -v "^$2=" "$1" || true; printf "%s=%s\n" "$2" "$3"; } >"$t" && mv -f -- "$t" "$1"' \
    sh "$ENVF" "$1" "$2" >>"$LOG" 2>&1 || stop "Could not set $1 in $ENVF." "The log: $LOG"
  return 0
}

# A file of root that no other account can change: owner root (or, in a test, the test's own
# account), not writable by the group or the others, not a link.
TRUST_UID=0
[ "$TEST" = 0 ] || TRUST_UID=$(id -u)
root_owned() {
  [ -e "$1" ] && [ ! -L "$1" ] || return 1
  ro_u=$(stat -c %u -- "$1") ro_m=$(stat -c %a -- "$1")
  [ "$ro_u" = 0 ] || [ "$ro_u" = "$TRUST_UID" ] || return 1
  [ $((8#$ro_m & 8#022)) = 0 ]
}
# A parent folder: the same, or a folder of root with the sticky bit (/tmp): its other accounts
# cannot rename or remove a folder of root in it.
root_parent() {
  root_owned "$1" && return 0
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u -- "$1")" = 0 ] && [ $((8#$(stat -c %a -- "$1") & 8#1000)) != 0 ]
}

# Writes a file of root from a companion when its text differs. 0: changed (or would be).
put_file() { # <companion> <target> <mode>
  if [ -f "$(R "$2")" ] && cmp -s -- "$1" "$(R "$2")"; then return 1; fi
  act "write $2" install -o root -g root -m "$3" -T -- "$1" "$2"
  return 0
}
dir_root() { # <folder>: a folder of root, mode 0755
  if [ -d "$(R "$1")" ] && [ ! -L "$(R "$1")" ] && [ "$(stat -c %u:%a -- "$(R "$1")")" = 0:755 ]; then return 0; fi
  act "make $1 (root, 0755)" install -d -o root -g root -m 0755 "$1"
}

# WSL reads /etc/wsl.conf when the guest starts. Its settings are in force when the guest started
# after this script wrote the file: a mark keeps the start in which the file was written (the
# kernel's boot id and the start time of process 1). A WSLInterop entry under
# /proc/sys/fs/binfmt_misc is no sign: a real WSL guest keeps it with [interop] enabled=false.
WSL_MARK=$STATE/wsl-conf-start
wsl_start() {
  ws_boot=$(cat "$(R /proc/sys/kernel/random/boot_id)" 2>/dev/null)
  ws_tick=$(sed 's/^.*) //' "$(R /proc/1/stat)" 2>/dev/null | awk '{ print $20 }')
  [ -n "$ws_boot" ] && [ -n "$ws_tick" ] || stop "The start of the guest cannot be read (/proc/sys/kernel/random/boot_id, /proc/1/stat)."
  printf '%s %s\n' "$ws_boot" "$ws_tick"
}
# The mount points of a drive of Windows: a drvfs mount (the type drvfs, or 9p with aname=drvfs), or a
# 9p or virtiofs mount on /mnt/<letter>. The other 9p mounts of WSL (/usr/lib/wsl/drivers,
# aname=drivers) are no drive.
wsl_drives() {
  awk '$3 == "drvfs" || $4 ~ /(^|[,;])aname=drvfs([,;]|$)/ || ($3 ~ /^(9p|virtiofs)$/ && $2 ~ /^\/mnt\/[A-Za-z](\/|$)/) { print $2 }' \
    "$(R /proc/self/mounts)" 2>/dev/null | head -n 3 | tr '\n' ' ' | sed 's/ $//'
}

# The small parser of the release files (JSON and the signers file), Python in its own mode (-I):
# it reads data, it runs nothing of a release.
PY='
import datetime, json, os, re, sys

def die(msg):
    print(msg)
    sys.exit(1)

def whole(v):
    return type(v) is int and v >= 0

cmd = sys.argv[1]
if cmd == "signers":
    # The strict form of scripts/release/release.mjs (parseSigners).
    path = sys.argv[2]
    raw = open(path, "rb").read()
    if len(raw) > 8192: die("is larger than 8192 bytes")
    try: text = raw.decode("ascii")
    except UnicodeDecodeError: die("holds a character that is not ASCII")
    lines = text.split("\n")
    if lines and lines[-1] == "": lines.pop()
    seq = mn = None
    names, blobs = set(), set()
    head = bytes.fromhex("0000000b7373682d6564323535313900000020")
    import base64, binascii
    for n, l in enumerate(lines, 1):
        if "\r" in l or not re.fullmatch(r"[\x20-\x7e]*", l): die("line %d holds a character that is not printable ASCII" % n)
        if l == "": continue
        if re.match(r"#\s*(seq|min-signatures)\b", l):
            s = re.fullmatch(r"# seq=(0|[1-9][0-9]{0,8})", l)
            m = re.fullmatch(r"# min-signatures=(0|[1-9][0-9]{0,8})", l)
            if s:
                if seq is not None: die("line %d is a second seq line" % n)
                seq = int(s.group(1))
            elif m:
                if mn is not None: die("line %d is a second min-signatures line" % n)
                mn = int(m.group(1))
            else: die("line %d is not of the form \"# seq=<N>\" or \"# min-signatures=<M>\"" % n)
            continue
        if l.startswith("#"): continue
        k = re.fullmatch(r"([a-z0-9-]{1,32})@choibot namespaces=\"choibot-release\" ssh-ed25519 ([A-Za-z0-9+/]{68})", l)
        if not k: die("line %d is not a key line, a comment or blank" % n)
        try: key = base64.b64decode(k.group(2), validate=True)
        except binascii.Error: die("line %d: the key is not base64" % n)
        if len(key) != 51 or not key.startswith(head): die("line %d: the key is not an ed25519 public key" % n)
        if k.group(1) in names or k.group(2) in blobs: die("line %d: a name or a key is there twice" % n)
        names.add(k.group(1)); blobs.add(k.group(2))
        if len(names) > 8: die("has more than 8 keys")
    if seq is None: die("has no \"# seq=<N>\" line")
    if mn is None: die("has no \"# min-signatures=<M>\" line")
    if mn < 1 or mn > 8 or mn > len(names): die("asks for %d signatures, with %d keys" % (mn, len(names)))
    print(seq, mn, len(names))
elif cmd == "version":
    # Only the release number, to find the folder of a GitHub release (digits only).
    try: d = json.load(open(sys.argv[2], encoding="utf-8"))
    except Exception: die("The release index is not JSON.")
    v = d.get("version") if isinstance(d, dict) else None
    if not whole(v) or v < 1: die("The release index has no release number.")
    print(v)
elif cmd == "sigs":
    path, out = sys.argv[2], sys.argv[3]
    try: d = json.load(open(path, encoding="utf-8"))
    except Exception: die("The signatures file of the release index is not JSON.")
    if not isinstance(d, dict) or type(d.get("v")) is not int or d.get("v") != 1 or not isinstance(d.get("sigs"), list) or not 1 <= len(d["sigs"]) <= 8:
        die("The signatures file of the release index is not of form 1 (1 to 8 signatures).")
    for i, s in enumerate(d["sigs"]):
        p = s.get("principal") if isinstance(s, dict) else None
        g = s.get("sig") if isinstance(s, dict) else None
        if not isinstance(p, str) or not re.fullmatch(r"[a-z0-9-]{1,32}@choibot", p):
            die("Signature %d of the release index has no signer name of the form <name>@choibot." % (i + 1))
        if not isinstance(g, str) or not re.fullmatch(r"-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]{1,4096}-----END SSH SIGNATURE-----\n?", g):
            die("Signature %d of the release index is not an SSH signature." % (i + 1))
        with open(os.path.join(out, "%d.sig" % i), "w") as f: f.write(g if g.endswith("\n") else g + "\n")
        print(i, p)
elif cmd == "index":
    path, machine, now = sys.argv[2], sys.argv[3], int(sys.argv[4])
    try: d = json.load(open(path, encoding="utf-8"))
    except Exception: die("The release index is not JSON.")
    if not isinstance(d, dict) or type(d.get("v")) is not int or d.get("v") != 2: die("The release index is not of form 2.")
    v, f, size, sha = d.get("version"), d.get("file"), d.get("size"), d.get("sha256")
    if not whole(v) or v < 1: die("The release index has no release number.")
    if not isinstance(f, str) or not re.fullmatch(r"choibot-%d-[0-9a-f]{12}-linux-(x64|arm64)\.tar\.gz" % v, f):
        die("The release index names no archive of release %d." % v)
    if not whole(size) or not 0 < size < 4 * 1024 ** 3: die("The release index has no size of its archive.")
    if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha): die("The release index has no SHA-256 of its archive.")
    arch = d.get("arch")
    if arch != machine or f.endswith("-x64.tar.gz") != (machine == "x86_64"):
        die("The release is for another chip (%s); this guest is %s." % (arch, machine))
    if d.get("os") != "ubuntu-24.04": die("The release is for another system (%s), not for Ubuntu 24.04." % d.get("os"))
    e = d.get("expires")
    try: end = datetime.datetime.strptime(e, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()
    except Exception: die("The release index has no end date.")
    if now >= end: die("The release index expired on %s. A new release comes with a new index." % e)
    if d.get("hold") is True: die("The release is held: its publisher stopped it for now. Try again later.")
    rv = d.get("revoke", [])
    if not isinstance(rv, list) or v in rv: die("The release %d is withdrawn by its index." % v)
    print(v, f, size, sha)
else:
    die("unknown command")
'
py() { python3 -I -c "$PY" "$@"; }

# A download: https only (also after a redirect), TLS 1.2 or newer, a size cap.
fetch() { # <address> <file> <max bytes>
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 \
    --max-filesize "$3" -o "$2" "$1" 2>>"$LOG"
}

# ==== the steps ====================================================================================

# A former run that ended before the strong-done mark (also a hard end: no EXIT trap) can leave
# linger on: the console then starts with the guest, with no strong protection. It stops first, so a
# stop in a step before the install leaves no console up. A full run starts it again (step 17).
if { [ "$(id -u)" = 0 ] || [ "$DRY" = 1 ]; } && [ ! -f "$(R "$STATE/strong-done")" ] && [ -n "$(pw_get "$CONSOLE_USER")" ]; then
  if [ "$DRY" = 1 ]; then
    would "stop the console of a former run first (no strong-done mark): linger off for $CONSOLE_USER, user@$CONSOLE_NUM.service stopped"
  elif console_off; then
    say "A former run did not reach strong protection: the console is stopped (linger off for $CONSOLE_USER)."
  else
    stop "The console of a former run could not be stopped." "As root: $OFF_CMDS" "The log: $LOG"
  fi
fi

# ---- 1. Checks before the set-up -----------------------------------------------------------------
step "Checks before the set-up"
if [ "$(id -u)" != 0 ] && [ "$DRY" = 0 ]; then
  stop "guest-setup.sh runs as root in the guest." "As another account, --dry-run shows the steps and changes nothing."
fi
os_id=$(sed -n 's/^ID=//p' "$(R /etc/os-release)" 2>/dev/null | tr -d '"')
os_ver=$(sed -n 's/^VERSION_ID=//p' "$(R /etc/os-release)" 2>/dev/null | tr -d '"')
[ "$os_id-$os_ver" = ubuntu-24.04 ] || stop "This guest is not Ubuntu 24.04 (it is ${os_id:-unknown} ${os_ver:-}). The engine starts the Ubuntu 24.04 image."
MACHINE=$(uname -m)
case $MACHINE in x86_64 | aarch64) ;; *) stop "This guest's chip ($MACHINE) has no release of $NAME." ;; esac
# This script and its companions: root's own files, in folders of root. Root reads them and trusts
# the signers file: no other account may change them.
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P) || stop "The folder of guest-setup.sh cannot be read."
for f in guest-setup.sh wsl.conf chrony-local.conf release-signers; do
  [ -f "$HERE/$f" ] || stop "$HERE/$f is missing. The host tool copies the whole folder deploy/local."
  root_owned "$HERE/$f" || stop "$HERE/$f can be changed by an account other than root." "Give the folder to root (chown -R root:root, chmod go-w), then run this again."
done
d=$HERE
while :; do
  root_parent "$d" || stop "The folder $d can be changed by an account other than root." "Put the set-up files in a folder of root, then run this again."
  [ "$d" != / ] || break
  d=$(dirname -- "$d")
done
# The folders in which this set-up and strong-setup make new folders: root's, and no other account
# can write in them (else it could rename a folder of root there and put its own one in its place).
# And no access list: a new folder takes the default list of its parent, and then another account
# has entries in a home or a data folder (the helper refuses such a folder). A fresh guest has none.
for d in / /home /srv /opt /etc /var/lib /usr/local/lib; do
  [ -e "$(R "$d")" ] || continue
  root_owned "$(R "$d")" || stop "The folder $d can be changed by an account other than root." "A fresh guest gives it to root, mode 755. Use a new guest."
  case $(ls -ld -- "$(R "$d")" 2>/dev/null) in
    ??????????+*) stop "The folder $d has an access list: a new folder in it would take its entries." "A fresh guest has none. Use a new guest, or remove the list (setfacl -b -k $d), then run this again." ;;
  esac
done
# The data disk (Mac): root's, as the folders above. A disk where strong protection was on holds the
# agents and the sessions of a former guest; this set-up removes what a first start writes and wants
# a home where no agent ran, so on such a disk it would remove the data. Stop before anything changes.
if [ -n "$DISK" ]; then
  for d in "$DISK" "$DISK/choibot"; do
    [ -e "$(R "$d")" ] || continue
    root_owned "$(R "$d")" || stop "The folder $d of the data disk can be changed by an account other than root."
    case $(ls -ld -- "$(R "$d")" 2>/dev/null) in
      ??????????+*) stop "The folder $d of the data disk has an access list." ;;
    esac
  done
  if [ -e "$(R "$DISK/choibot/strong-done")" ] && [ ! -e "$(R "$STATE/strong-done")" ]; then
    stop "The data disk at $DISK holds the data of a former guest: this set-up does not take it over yet. Nothing changed." \
      "Keep the disk as it is. Start the former guest again, or give this guest a new data disk."
  fi
fi
say "Ubuntu 24.04 on $MACHINE; engine $ENGINE (the edition $EDITION); the console's port $PORT."
[ "$DRY" = 0 ] || say "A dry run: nothing changes."
if [ "$DRY" = 0 ]; then
  install -m 0600 -o root -g root /dev/null "$LOG.new" 2>/dev/null && { [ -f "$LOG" ] || mv -f "$LOG.new" "$LOG"; rm -f "$LOG.new"; }
  printf '\n== %s guest-setup.sh %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "--engine $ENGINE --port $PORT" >>"$LOG"
fi

# ---- 2. Packages ----------------------------------------------------------------------------------
step "Packages"
# build-essential: the set-up of the release (choibot setup) asks for make and g++.
PACKAGES="dtach git curl acl sudo openssh-client chrony ca-certificates python3 iproute2 build-essential"
missing=''
for p in $PACKAGES; do
  if [ -z "$TROOT" ] && dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed'; then continue; fi
  missing="$missing $p"
done
missing=${missing# }
if [ -z "$missing" ]; then
  say "All there: $PACKAGES."
else
  act "install from Ubuntu's store: $missing" sh -c 'DEBIAN_FRONTEND=noninteractive apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "$@"' sh $missing
fi

# ---- 3. The clock ---------------------------------------------------------------------------------
# After a sleep of the computer the guest's clock is late; chrony steps it at each large difference.
step "The clock"
if [ "$DRY" = 0 ]; then install -d -o root -g root -m 0755 /etc/chrony/conf.d; fi
if put_file "$HERE/chrony-local.conf" /etc/chrony/conf.d/choibot-local.conf 0644; then
  if [ "$DRY" = 1 ]; then would "restart chrony"
  elif ! systemctl restart chrony >>"$LOG" 2>&1; then warn "chrony did not restart; the clock rule takes effect at the next start of the guest."; fi
else
  say "The clock rule is in place."
fi

# ---- 4. The data disk (Mac) -----------------------------------------------------------------------
# The folders of the data disk, bound to their places: <folder on the disk>:<place>:<owner>:<mode>.
DISK_DIRS="home-choibot:/home/$CONSOLE_USER:$CONSOLE_NUM:0750
home-choibot-agent:/home/$AGENT_USER:$AGENT_NUM:0750
home-choibot-chief:/home/$CHIEF_USER:$CHIEF_NUM:0750
agent-homes:/srv/choibot/agent-homes:0:0755
workspace:$WORKSPACE:$CONSOLE_NUM:0750
update:/var/lib/choibot-update:0:0755"
step "The data disk"
if [ "$ENGINE" = wsl ]; then
  say "The data disk is for a Mac guest only: a Windows guest keeps its data on its one disk."
elif [ -z "$DISK" ]; then
  say "No data disk given: the data stays on the system disk."
else
  if [ "$DRY" = 0 ] && ! mountpoint -q "$DISK"; then stop "The data disk is not mounted at $DISK."; fi
  # A place that holds files and is not bound yet would be hidden by the bind: stop.
  while IFS=: read -r dd_name dd_place dd_owner dd_mode; do
    if [ -d "$(R "$dd_place")" ] && ! mountpoint -q "$(R "$dd_place")" 2>/dev/null \
      && [ -n "$(ls -A "$(R "$dd_place")" 2>/dev/null)" ]; then
      stop "$dd_place holds files and is not on the data disk. They would be hidden." "Move them to $DISK/choibot/$dd_name, then run this again."
    fi
    if [ ! -d "$(R "$DISK/choibot/$dd_name")" ]; then
      act "make $DISK/choibot/$dd_name (owner $dd_owner, $dd_mode)" sh -c 'install -d -o root -g root -m 0755 "$1" && install -d -o "$3" -g "$3" -m "$4" "$1/$2"' \
        sh "$DISK/choibot" "$dd_name" "$dd_owner" "$dd_mode"
    fi
  done <<EOF
$DISK_DIRS
EOF
  # The root script that binds them, at each start before the console's user services.
  dd_tmp=$(mktemp) || stop "No temporary file."
  {
    printf '#!/bin/sh\n# Written by guest-setup.sh of %s: binds the folders of the data disk to their places.\nset -u\ndisk=%s\n' "$NAME" "$DISK"
    printf '%s\n' 'n=0' 'until mountpoint -q "$disk"; do' \
      '  n=$((n + 1)); [ "$n" -le 120 ] || { echo "the data disk $disk is not mounted" >&2; exit 1; }' '  sleep 1' 'done' \
      'bind() {' '  [ -d "$disk/choibot/$1" ] || { echo "$disk/choibot/$1 is missing" >&2; exit 1; }' \
      '  mountpoint -q "$2" && return 0' '  [ -d "$2" ] || mkdir -p -m 0755 "$2" || exit 1' \
      '  [ -z "$(ls -A "$2")" ] || { echo "$2 holds files: no bind over them" >&2; exit 1; }' \
      '  mount --bind "$disk/choibot/$1" "$2" || exit 1' '}'
    while IFS=: read -r dd_name dd_place _ _; do printf 'bind %s %s\n' "$dd_name" "$dd_place"; done <<EOF
$DISK_DIRS
EOF
  } >"$dd_tmp"
  dd_unit=$(mktemp) && dd_drop=$(mktemp) || stop "No temporary file."
  # Lima mounts the data disk in its boot script, in cloud-init's last stage, after
  # multi-user.target: so the console's user manager wants this unit, not multi-user.target.
  printf '%s\n' '[Unit]' "Description=$NAME: the folders of the data disk" 'After=local-fs.target' "Before=user@$CONSOLE_NUM.service" \
    '' '[Service]' 'Type=oneshot' 'RemainAfterExit=yes' 'TimeoutStartSec=180' 'ExecStart=/usr/local/sbin/choibot-data-disk' \
    '' '[Install]' "WantedBy=user@$CONSOLE_NUM.service" >"$dd_unit"
  printf '%s\n' '[Unit]' 'Requires=choibot-data-disk.service' 'After=choibot-data-disk.service' >"$dd_drop"
  dd_changed=0
  if [ "$DRY" = 0 ]; then install -d -o root -g root -m 0755 "/etc/systemd/system/user@$CONSOLE_NUM.service.d"; fi
  put_file "$dd_tmp" /usr/local/sbin/choibot-data-disk 0755 && dd_changed=1
  put_file "$dd_unit" /etc/systemd/system/choibot-data-disk.service 0644 && dd_changed=1
  put_file "$dd_drop" "/etc/systemd/system/user@$CONSOLE_NUM.service.d/choibot-data-disk.conf" 0644 && dd_changed=1
  rm -f -- "$dd_tmp" "$dd_unit" "$dd_drop"
  if [ "$dd_changed" = 1 ]; then
    act "reload systemd and bind the folders of the data disk" sh -c 'systemctl daemon-reload && systemctl reenable choibot-data-disk.service && systemctl restart choibot-data-disk.service'
  elif [ "$DRY" = 0 ] && ! systemctl is-active --quiet choibot-data-disk.service; then
    act "bind the folders of the data disk" systemctl start choibot-data-disk.service
  else
    say "The folders of the data disk are bound."
  fi
fi

# ---- 5. The accounts ------------------------------------------------------------------------------
step "The accounts"
# A group of the right number, or none of that name and number. 0: there; 1: to make.
group_state() { # <name> <number>
  gs_n=$(gr_get "$1") gs_i=$(gr_get "$2")
  if [ -n "$gs_n" ]; then
    [ "$(printf '%s' "$gs_n" | cut -d: -f3)" = "$2" ] || stop "The group $1 has the number $(printf '%s' "$gs_n" | cut -d: -f3), not $2."
    return 0
  fi
  [ -z "$gs_i" ] || stop "The group number $2 belongs to $(printf '%s' "$gs_i" | cut -d: -f1), not to $1."
  return 1
}
for acct in "$CONSOLE_USER:$CONSOLE_NUM" "$AGENT_USER:$AGENT_NUM" "$CHIEF_USER:$CHIEF_NUM"; do
  a_name=${acct%:*} a_num=${acct#*:}
  a_pw=$(pw_get "$a_name") a_byid=$(pw_get "$a_num")
  if [ -n "$a_pw" ]; then
    [ "$(printf '%s' "$a_pw" | cut -d: -f3)" = "$a_num" ] || stop "The account $a_name has the number $(printf '%s' "$a_pw" | cut -d: -f3), not $a_num." \
      "The numbers are fixed (a data disk keeps its owners). Use a new guest."
    [ "$(printf '%s' "$a_pw" | cut -d: -f4)" = "$a_num" ] || stop "The account $a_name has the group number $(printf '%s' "$a_pw" | cut -d: -f4), not $a_num."
    group_state "$a_name" "$a_num" || stop "The account $a_name has no group $a_name."
    say "$a_name ($a_num) is there."
    continue
  fi
  [ -z "$a_byid" ] || stop "The number $a_num belongs to $(printf '%s' "$a_byid" | cut -d: -f1), not to $a_name." "The numbers are fixed (a data disk keeps its owners). Use a new guest."
  if group_state "$a_name" "$a_num"; then mkgroup=''; else mkgroup=1; fi
  if [ "$DRY" = 1 ]; then
    if [ -n "$mkgroup" ]; then would "make the group $a_name ($a_num) and the account $a_name ($a_num)"
    else would "make the account $a_name ($a_num)"; fi
    continue
  fi
  [ -z "$mkgroup" ] || act "make the group $a_name ($a_num)" groupadd -g "$a_num" "$a_name"
  if [ -d "/home/$a_name" ]; then
    act "make the account $a_name ($a_num), home /home/$a_name (there already)" useradd -u "$a_num" -g "$a_num" -M -d "/home/$a_name" -s /bin/bash "$a_name"
    # A new home on the data disk is empty: the shell's own start files, as useradd -m gives them.
    for sk in /etc/skel/.[!.]*; do
      [ -f "$sk" ] && [ ! -e "/home/$a_name/${sk##*/}" ] || continue
      runuser -u "$a_name" -- cp -- "$sk" "/home/$a_name/${sk##*/}" >>"$LOG" 2>&1 || true
    done
  else
    act "make the account $a_name ($a_num) and its home" useradd -u "$a_num" -g "$a_num" -m -d "/home/$a_name" -s /bin/bash "$a_name"
  fi
done
if group_state "$SHARED_GROUP" "$SHARED_NUM"; then
  say "$SHARED_GROUP ($SHARED_NUM) is there."
elif [ "$DRY" = 1 ]; then
  would "make the group $SHARED_GROUP ($SHARED_NUM)"
else
  act "make the group $SHARED_GROUP ($SHARED_NUM)" groupadd -g "$SHARED_NUM" "$SHARED_GROUP"
fi

# ---- 6. WSL settings ------------------------------------------------------------------------------
step "WSL settings"
# Exit code 3: the host tool restarts the guest (wsl --terminate <name>), then runs this again.
W_RESTART=0
if [ "$ENGINE" = lima ]; then
  say "Not a WSL guest: nothing to do."
else
  # systemd as process 1, the default user, no drive of Windows, no start of a Windows program.
  if put_file "$HERE/wsl.conf" /etc/wsl.conf 0644; then wsl_changed=1; else wsl_changed=0; say "/etc/wsl.conf is in place."; fi
  W_START=$(wsl_start) || exit 1
  w_mark=$(cat "$(R "$WSL_MARK")" 2>/dev/null)
  w_why=''
  if [ "$(cat "$(R /proc/1/comm)" 2>/dev/null)" != systemd ]; then w_why="systemd is not process 1 yet"
  elif [ "$wsl_changed" = 1 ]; then w_why="the new /etc/wsl.conf takes effect at the next start of the guest"
  elif [ -z "$w_mark" ]; then w_why="no start of the guest is known after /etc/wsl.conf was written"
  elif [ "$w_mark" = "$W_START" ]; then w_why="the guest did not restart after /etc/wsl.conf was written"
  fi
  # No mark: the file can be older than this start, but no restart after it is proved. One more.
  if [ "$wsl_changed" = 1 ] || [ -z "$w_mark" ]; then
    dir_root "$STATE"
    act "keep this start of the guest in $WSL_MARK" sh -c 'printf "%s\n" "$1" >"$2"' sh "$W_START" "$WSL_MARK"
  fi
  if [ -n "$w_why" ]; then
    # A console of a former run must not run on with settings that are not in force.
    [ ! -f "$(R "$STATE/install-done")" ] || HALT=1
    if [ "$DRY" = 1 ]; then
      would "stop here with exit code 3: $w_why (the host tool restarts the guest, then runs this again)"
      W_RESTART=1
    else
      printf '! %s: the guest must restart once (wsl --terminate <name>), then run this again.\n' "$w_why"
      exit 3
    fi
  else
    # The guest started with the settings: a drive that is still mounted does not go with one more start.
    w_drives=$(wsl_drives)
    [ -z "$w_drives" ] || [ ! -f "$(R "$STATE/install-done")" ] || HALT=1
    [ -z "$w_drives" ] || stop "A drive of Windows is mounted in the guest ($w_drives), with /etc/wsl.conf in force (automount off)." \
      "A new start of the guest does not remove it. Make a new guest, then run this set-up in it."
    say "The settings of /etc/wsl.conf are in force: the guest started after they were written; no drive of Windows is mounted."
  fi
fi

# ---- 7. The folders -------------------------------------------------------------------------------
step "The folders"
dir_console() { # <folder> <mode when new>: a folder of the console's account
  if [ -d "$(R "$1")" ] && [ ! -L "$(R "$1")" ]; then
    [ "$TEST" = 1 ] || [ "$(stat -c %u -- "$1")" = "$CONSOLE_NUM" ] || stop "$1 is not a folder of $CONSOLE_USER."
    return 0
  fi
  act "make $1 ($CONSOLE_USER, $2)" install -d -o "$CONSOLE_NUM" -g "$CONSOLE_NUM" -m "$2" "$1"
}
dir_root /srv/choibot
dir_console "$WORKSPACE" 0750
dir_console "$BASE" 0755
dir_root "$ETC"
dir_root "$STATE"
say "The workspace of the agents: $WORKSPACE. The install: $BASE."

# ---- 8. The release -------------------------------------------------------------------------------
step "The release"
INSTALLED=''
[ -f "$(R "$STATE/install-done")" ] && INSTALLED=$(cat "$(R "$STATE/install-done")")
REL=$STATE/release
IDX_NAME=${INDEX_URL##*/}
if [ -n "$INSTALLED" ]; then
  REL_FILE=${INSTALLED#* }
  say "Release ${INSTALLED%% *} is installed. A new release is the updater's work."
else
  # The signers file: root's copy in /etc/choibot. A newer one (a higher seq) of the set-up files
  # takes its place; an older one never does.
  cp_line=$(py signers "$HERE/release-signers") || stop "The signers file $HERE/release-signers is not valid: $cp_line."
  set -- $cp_line
  cp_seq=$1
  SIGNERS_USE=$(R "$SIGNERS")
  if [ -f "$(R "$SIGNERS")" ]; then
    in_line=$(py signers "$(R "$SIGNERS")") || stop "The signers file $SIGNERS is not valid: $in_line."
    set -- $in_line
    in_seq=$1
  else in_seq=-1; fi
  if [ "$cp_seq" -gt "$in_seq" ]; then
    if [ "$DRY" = 1 ]; then would "write $SIGNERS (seq $cp_seq)"; SIGNERS_USE=$HERE/release-signers
    else act "write $SIGNERS (seq $cp_seq)" install -o root -g root -m 0644 -T -- "$HERE/release-signers" "$SIGNERS"; fi
  elif [ "$cp_seq" = "$in_seq" ] && ! cmp -s -- "$HERE/release-signers" "$(R "$SIGNERS")"; then
    stop "$SIGNERS and the set-up's signers file have the same seq ($cp_seq) and another text."
  else
    say "The signers file $SIGNERS is in place (seq $in_seq)."
  fi
  s_line=$(py signers "$SIGNERS_USE") || stop "The signers file $SIGNERS is not valid: $s_line."
  set -- $s_line
  NEED=$2
  [ "$NEED" -ge "$MIN_SIGNATURES" ] || stop "The signers file $SIGNERS asks for fewer than $MIN_SIGNATURES signatures ($NEED)." \
    "The rule of a release is at least $MIN_SIGNATURES signers. Nothing of the release was used."

  if [ "$DRY" = 1 ]; then WORK=$(mktemp -d) || stop "No temporary folder."
  else
    rm -rf -- "$STATE/work"
    install -d -o root -g root -m 0700 "$STATE/work" || stop "Could not make $STATE/work."
    WORK=$STATE/work
  fi
  # The index and its signatures: new at each run (a former run's copies are not used again).
  fetch "$INDEX_URL" "$WORK/$IDX_NAME" 1048576 || stop "The release index could not be downloaded ($INDEX_URL)."
  v_out=$(py version "$WORK/$IDX_NAME") || stop "$v_out"
  # A GitHub address of the newest release ("releases/latest/download") names no fixed folder:
  # the signatures and the archive come from the folder of the index's own release.
  if [[ $INDEX_URL =~ ^(https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases)/latest/download/[^/]+$ ]]; then
    REL_URL=${BASH_REMATCH[1]}/download/v$v_out
  else
    REL_URL=${INDEX_URL%/*}
  fi
  fetch "$REL_URL/$IDX_NAME.sigs" "$WORK/$IDX_NAME.sigs" 65536 \
    || stop "The signatures of the release index could not be downloaded ($REL_URL/$IDX_NAME.sigs). Nothing of the release was used."
  # The signatures: each with ssh-keygen -Y verify against the signers file; a signer counts once.
  mkdir -p "$WORK/sigs"
  sg_out=$(py sigs "$WORK/$IDX_NAME.sigs" "$WORK/sigs") || stop "$sg_out Nothing of the release was used."
  good=''
  while read -r sg_i sg_p; do
    case " $good " in *" $sg_p "*) continue ;; esac
    if ssh-keygen -Y verify -f "$SIGNERS_USE" -I "$sg_p" -n "$NAMESPACE" -s "$WORK/sigs/$sg_i.sig" <"$WORK/$IDX_NAME" >/dev/null 2>&1; then
      good="${good:+$good }$sg_p"
    fi
  done <<EOF
$sg_out
EOF
  n_good=0
  [ -z "$good" ] || n_good=$(printf '%s\n' $good | wc -l)
  if [ "$n_good" -lt "$NEED" ]; then
    if [ "$n_good" = 1 ]; then w=signature; else w=signatures; fi
    stop "The release index is not signed as the rule needs: $n_good good $w of $NEED needed. Nothing of the release was used."
  fi
  say "$n_good good signatures ($good), $NEED needed."
  # The index's own checks: the archive, the chip, the system, the end date, a hold, a withdrawal.
  ix=$(py index "$WORK/$IDX_NAME" "$MACHINE" "$(date +%s)") || stop "$ix Nothing of the release was used."
  set -- $ix
  REL_VERSION=$1 REL_FILE=$2 REL_SIZE=$3 REL_SHA=$4
  say "The index: release $REL_VERSION, $REL_FILE ($REL_SIZE bytes)."
  # The archive: the one that a cut run kept, when it is still the index's (no second download of
  # some 200 MB), else a new download. Each is checked here.
  TARF=$(R "$REL/$REL_FILE")
  if [ -f "$TARF" ] && [ "$(stat -c %s -- "$TARF")" = "$REL_SIZE" ] && [ "$(sha256sum -- "$TARF" | cut -d' ' -f1)" = "$REL_SHA" ]; then
    say "The archive that a former run kept is the one of this index: no new download."
  else
    TARF=$WORK/$REL_FILE
    fetch "$REL_URL/$REL_FILE" "$TARF" "$REL_SIZE" || stop "The release archive could not be downloaded ($REL_URL/$REL_FILE). Nothing of the release was used."
  fi
  [ "$(stat -c %s -- "$TARF")" = "$REL_SIZE" ] || stop "The release archive is not the one of the index (size). Nothing of the release was used."
  [ "$(sha256sum -- "$TARF" | cut -d' ' -f1)" = "$REL_SHA" ] || stop "The release archive is not the one of the index (SHA-256). Nothing of the release was used."
  say "The archive has the size and SHA-256 as the index says."
  # Only now a file of the release is used: its installer, from the checked archive.
  mkdir -p "$WORK/x"
  tar -xzf "$TARF" -C "$WORK/x" --no-same-owner --no-same-permissions app/install.sh 2>>"$LOG" && [ -f "$WORK/x/app/install.sh" ] \
    || stop "The release archive has no app/install.sh."
  if [ "$DRY" = 1 ]; then
    would "keep the checked release in $REL ($REL_FILE, $IDX_NAME, $IDX_NAME.sigs, install.sh), root's, readable by $CONSOLE_USER"
  else
    say "keep the checked release in $REL"
    rm -rf -- "$REL.new"
    install -d -o root -g "$CONSOLE_NUM" -m 0750 "$REL.new" \
      && mv -- "$TARF" "$WORK/$IDX_NAME" "$WORK/$IDX_NAME.sigs" "$WORK/x/app/install.sh" "$REL.new/" \
      && chown root:"$CONSOLE_NUM" "$REL.new"/* && chmod 0640 "$REL.new"/* \
      && rm -rf -- "$REL" && mv -- "$REL.new" "$REL" || stop "Could not keep the checked release in $REL."
  fi
fi

# ---- 9. The services of choibot -------------------------------------------------------------------
# The installer starts the console as a service of choibot's own systemd (linger).
step "The services of choibot"
wait_bus() {
  wb_n=0
  until [ -S "/run/user/$CONSOLE_NUM/bus" ]; do
    wb_n=$((wb_n + 1))
    [ "$wb_n" -le 60 ] || stop "The services of $CONSOLE_USER did not start in 60 s (no /run/user/$CONSOLE_NUM/bus)."
    sleep 1
  done
}
# From here to the strong-done mark, the console can run with no strong protection: an end with an
# error stops it (cleanup).
[ -f "$(R "$STATE/strong-done")" ] || HALT=1
if [ -n "$INSTALLED" ]; then
  say "The install is done: the console starts at the end of the list."
else
  act "turn on linger for $CONSOLE_USER (its own services run without a login)" loginctl enable-linger "$CONSOLE_USER"
  [ "$DRY" = 1 ] || wait_bus
fi

# ---- 10. The install ------------------------------------------------------------------------------
# The installer of the checked release, as choibot, in release mode. Its set-up writes HOST=127.0.0.1
# before the console's first start: the console listens on the guest's loopback only. The computer's
# browser reaches it through the engine's port forward (for the console a loopback peer). Its first
# page is the locked pairing page: no device is paired, no agent runs, no key is there.
step "The install"
INSTALL_ENV="CHOIBOT_HOME=$BASE CHOIBOT_PORT=$PORT CHOIBOT_RELEASE=$REL/$REL_FILE CHOIBOT_RELEASE_INDEX=$REL/$IDX_NAME"
[ "$ENGINE" = lima ] || INSTALL_ENV="$INSTALL_ENV CHOIBOT_LOCAL=wsl"
if [ -n "$INSTALLED" ]; then
  say "Release ${INSTALLED%% *} is installed in $BASE."
elif [ "$DRY" = 1 ]; then
  would "run install.sh as $CONSOLE_USER: $INSTALL_ENV"
else
  say "install.sh as $CONSOLE_USER: $INSTALL_ENV"
  # No terminal (setsid), no input: the installer asks nothing and shows no pairing code.
  # shellcheck disable=SC2086 # the words of INSTALL_ENV are NAME=VALUE pairs with no space
  (cd / && setsid -w runuser -u "$CONSOLE_USER" -- env -i HOME="/home/$CONSOLE_USER" USER="$CONSOLE_USER" LOGNAME="$CONSOLE_USER" \
    SHELL=/bin/bash LANG=C.UTF-8 PATH="/home/$CONSOLE_USER/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    XDG_RUNTIME_DIR="/run/user/$CONSOLE_NUM" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$CONSOLE_NUM/bus" \
    $INSTALL_ENV sh "$REL/install.sh" </dev/null 2>&1) | tee -a "$LOG" | sed -u 's/^/    | /'
  in_rc=${PIPESTATUS[0]}
  [ "$in_rc" = 0 ] || stop "The installer stopped (code $in_rc). The lines above say why. Run this again after the repair."
  [ -f "$BASE/app/release.json" ] && [ -x "$BASE/bin/choibot" ] || stop "The installer ended, but $BASE has no release of $NAME."
  [ -x "/home/$CONSOLE_USER/.local/bin/claude" ] || as_console sh -c 'command -v claude' >/dev/null 2>&1 \
    || stop "The claude program could not be downloaded into the guest (from claude.ai). Strong protection needs it. Run this again."
  printf '%s %s\n' "$REL_VERSION" "$REL_FILE" >"$STATE/install-done"
  INSTALLED="$REL_VERSION $REL_FILE"
fi

# ---- 11. The settings -----------------------------------------------------------------------------
step "The settings"
RESTART=0
set_env WORKSPACE_DIR "$WORKSPACE" && RESTART=1
set_env HOST 127.0.0.1 && RESTART=1
if [ "$DRY" = 0 ]; then
  env_port=$(env_value PORT)
  [ "$env_port" = "$PORT" ] || stop "The console took the port ${env_port:-(none)}, not $PORT: the port $PORT is in use in the guest." \
    "The computer's port forward goes to $PORT. Free it, then run this again."
  # The installer's own workspace in the home is empty and not used: it goes.
  if [ -d "/home/$CONSOLE_USER/workspace" ] && [ -z "$(ls -A "/home/$CONSOLE_USER/workspace")" ]; then
    as_console rmdir "/home/$CONSOLE_USER/workspace" >>"$LOG" 2>&1 || true
  fi
fi
[ "$RESTART" = 1 ] || say "WORKSPACE_DIR=$WORKSPACE and HOST=127.0.0.1 are set."

# ---- 12. The console stops ------------------------------------------------------------------------
# Strong protection is set up on a computer where nothing of the console runs, and a change of its
# settings needs a new start. The console stops only when one of them is due.
step "The console stops"
STRONG_DONE=0
[ -f "$(R "$STATE/strong-done")" ] && STRONG_DONE=1
[ "$STRONG_DONE" = 1 ] || RESTART=1
[ "$(cat "$(R "$EDITION_FILE")" 2>/dev/null)" = "$EDITION" ] && [ "$(env_value CHOIBOT_EDITION)" = "$EDITION" ] || RESTART=1
if [ -n "$CLAIM" ] && [ "$(cat "$(R "$STATE/first-start.sha256")" 2>/dev/null)" != "$CLAIM" ]; then RESTART=1; fi
console_procs() { pgrep -u "$CONSOLE_NUM" >/dev/null 2>&1; }
# Before strong protection, the console's first start is the locked pairing page: no device is paired,
# no agent runs. A guest with a paired device (a device in the console's devices file) or a Claude
# session (~/.claude/projects not empty) was used: strong-setup must not take it for a new server, and
# its data stays. The files are choibot's: root reads them as choibot (a link there leads root nowhere
# else), on the made-up root of a test as they are. A read that fails stops the run.
used_guest() {
  ug_chief=$(env_value CHIEF_DATA_DIR)
  case $ug_chief in
    '') ug_chief=/home/$CONSOLE_USER/.local/share/choibot/chief ;;
    /*) ;;
    *) ug_chief=$BASE/app/$ug_chief ;;
  esac
  UG_DEVICES=$ug_chief/user-devices.json
  UG_SESSIONS=/home/$CONSOLE_USER/.claude/projects
  # shellcheck disable=SC2016 # the inner shell expands them
  ug_sh='if [ -e "$1" ] || [ -L "$1" ]; then grep -q "\"sha256\"" -- "$1"; r=$?
           if [ "$r" = 0 ]; then echo device; exit 0; fi
           [ "$r" = 1 ] || exit 2
         fi
         if [ -d "$2" ]; then l=$(ls -A -- "$2") || exit 2; [ -z "$l" ] || echo session; fi'
  if [ "$TEST" = 1 ]; then ug=$(sh -c "$ug_sh" sh "$(R "$UG_DEVICES")" "$(R "$UG_SESSIONS")" 2>/dev/null)
  elif pw_get "$CONSOLE_USER" >/dev/null; then ug=$(as_console timeout 5 sh -c "$ug_sh" sh "$UG_DEVICES" "$UG_SESSIONS" 2>>"$LOG")
  else return 0; fi || stop "The files of a used guest could not be read ($UG_DEVICES, $UG_SESSIONS)."
  case $ug in
    device) ug_what="a device is paired ($UG_DEVICES)" ;;
    session) ug_what="an agent ran (a Claude session in $UG_SESSIONS)" ;;
    *) return 0 ;;
  esac
  stop "This guest was used before strong protection was on: $ug_what." \
    "Nothing was removed. Strong protection needs a guest where no agent ran: make a new guest, then run this set-up in it."
}
if [ "$RESTART" = 0 ]; then
  say "No change needs a stop: the console runs on."
elif [ "$DRY" = 1 ]; then
  would "stop the console: linger off for $CONSOLE_USER, user@$CONSOLE_NUM.service stopped, no process of $CONSOLE_USER left"
  if [ "$STRONG_DONE" = 0 ]; then
    used_guest
    would "remove what the console's first start wrote (its agent records), as a new server has it"
  fi
else
  act "turn off linger for $CONSOLE_USER" loginctl disable-linger "$CONSOLE_USER"
  systemctl stop "user@$CONSOLE_NUM.service" >>"$LOG" 2>&1 || true
  cs_n=0
  while console_procs && [ "$cs_n" -lt 30 ]; do sleep 1; cs_n=$((cs_n + 1)); done
  console_procs && stop "$CONSOLE_USER still runs a process after 30 s: $(pgrep -a -u "$CONSOLE_NUM" | head -n 1)."
  say "The console is stopped: no process of $CONSOLE_USER."
  if [ "$STRONG_DONE" = 0 ]; then
    used_guest
    # The state of the console's first start goes: strong-setup wants a server where nothing ran.
    # No device is paired and no Claude session is there (used_guest): the records are the first start's.
    agent_dir=$(env_value AGENT_DATA_DIR)
    case $agent_dir in
      '') agent_dir=/home/$CONSOLE_USER/.local/share/choibot/agents ;;
      /*) ;;
      *) agent_dir=$BASE/app/$agent_dir ;;
    esac
    for sd in "$agent_dir"; do
      case $sd in "/home/$CONSOLE_USER"/?* | "$BASE"/?*) ;; *) stop "The data folder of the console ($sd) is at a place that this script does not know." ;; esac
      case $sd in *..*) stop "The data folder of the console ($sd) is not a plain path." ;; esac
      [ -d "$sd" ] && [ ! -L "$sd" ] || continue
      sd_n=$(find "$sd" -mindepth 1 | wc -l)
      [ "$sd_n" = 0 ] && continue
      as_console find "$sd" -mindepth 1 -delete >>"$LOG" 2>&1 || stop "What the console's first start wrote in $sd could not be removed."
      say "removed $sd_n entries that the console's first start wrote in $sd"
    done
  fi
fi

# ---- 13. Strong protection ------------------------------------------------------------------------
# strong-setup runs as root with the code in $BASE, which belongs to choibot. Root runs it only when
# that code is the checked release (each file the same, no file more, none that another account can
# write) and nothing of choibot runs. Root starts Node itself with tsx's own entry and no NODE_PATH:
# the release's .bin shims set NODE_PATH to folders of the build machine under /tmp, where any
# account can make files. Node looks for modules only in $BASE's folders, /opt/node_modules and
# /node_modules (root's; step 1 checks /opt) and root's own home. strong-setup itself starts
# programs of choibot during its run (its checks, the console); they run the checked release.
# On a data disk, a mark says that strong protection was on with this data (see step 4).
disk_mark() {
  [ -n "$DISK" ] && [ ! -e "$(R "$DISK/choibot/strong-done")" ] || return 0
  act "write $DISK/choibot/strong-done (the data disk had strong protection)" \
    install -o root -g root -m 0644 "$STATE/strong-done" "$DISK/choibot/strong-done"
}
step "Strong protection"
if [ "$STRONG_DONE" = 1 ]; then
  say "Strong protection is on (set up $(cat "$(R "$STATE/strong-done")"))."
  disk_mark
elif [ "$DRY" = 1 ]; then
  would "check that the code in $BASE is the checked release: each file the same, no file more, no file that another account can change"
  would "run strong-setup --user $CONSOLE_USER as root with Node and tsx's own entry, no NODE_PATH (before any agent runs)"
  [ -z "$DISK" ] || would "write $DISK/choibot/strong-done (the data disk had strong protection)"
  HALT=0
else
  console_procs && stop "$CONSOLE_USER runs a process: strong-setup waits for a computer where nothing of it runs."
  # No job of choibot can start between the check and the run: no crontab file, no at job.
  for cj in "/var/spool/cron/crontabs/$CONSOLE_USER" /var/spool/cron/atjobs/*; do
    [ -e "$cj" ] || continue
    case $cj in */atjobs/*) [ "$(stat -c %u -- "$cj")" = "$CONSOLE_NUM" ] || continue ;; esac
    stop "$CONSOLE_USER has a job that can start a program ($cj). Remove it (crontab -r -u $CONSOLE_USER, atrm), then run this again."
  done
  TARF=$REL/$REL_FILE
  [ -f "$TARF" ] || stop "The checked release $TARF is not there. Remove $STATE/install-done, then run this again."
  say "check that the code in $BASE is the checked release"
  tops=$(tar -tzf "$TARF" 2>>"$LOG" | sed 's#^\./##; s#/.*##' | sort -u) || stop "The checked release $TARF cannot be read."
  for t in $tops; do case $t in app | node | gh) ;; *) stop "The checked release has a part that the installer does not place: $t." ;; esac; done
  # Real folders, no links. Node and tsx look in the parent folders too (modules, package and
  # TypeScript settings): none of these names may be in $BASE, a folder of choibot.
  for t in "$BASE" $tops; do
    case $t in /*) tp=$t ;; *) tp=$BASE/$t ;; esac
    [ -d "$tp" ] && [ ! -L "$tp" ] || stop "$tp is not a folder of the release."
  done
  for t in node_modules package.json tsconfig.json jsconfig.json .pnp.cjs .pnp.js; do
    if [ -e "$BASE/$t" ] || [ -L "$BASE/$t" ]; then stop "$BASE/$t is not a file of the release: remove it, then run this again."; fi
  done
  # Each file of the archive: the same text, type and link. The owner, the time and the mode of the
  # unpacked files differ by design (the installer unpacks as choibot, with its own modes).
  cmp_out=$(cd "$BASE" && tar --compare -zf "$TARF" 2>&1)
  bad_line=$(printf '%s\n' "$cmp_out" | grep -v -E ': (Uid|Gid|Mode|Mod time) differs$' | grep -m1 .)
  [ -z "$bad_line" ] || stop "The code in $BASE is not the checked release: $bad_line"
  # No file more than the archive has. A name with a line break could hide one: stop on it.
  # shellcheck disable=SC2086 # tops: app node gh
  nl_name=$(cd "$BASE" && find $tops -name "*$NL*" -print -quit)
  [ -z "$nl_name" ] || stop "The code in $BASE has a file name with a line break."
  tar -tzf "$TARF" | sed 's#^\./##; s#/$##' | sort -u >"$STATE/list.release"
  # shellcheck disable=SC2086 # tops: app node gh
  (cd "$BASE" && find $tops) | sort -u >"$STATE/list.disk"
  extra=$(comm -13 "$STATE/list.release" "$STATE/list.disk" | head -n 5)
  rm -f -- "$STATE/list.release" "$STATE/list.disk"
  [ -z "$extra" ] || stop "The code in $BASE has files that the checked release does not have: $(printf '%s' "$extra" | tr '\n' ' ')"
  # No file or folder that another account can change: owner choibot or root; a write bit for the
  # group only with choibot's own group (no other member) or root's; none for the others; no access list.
  [ -z "$(gr_get "$CONSOLE_USER" | cut -d: -f4)" ] || stop "The group $CONSOLE_USER has other members: they could change the code in $BASE."
  ww=$(find "$BASE" -xdev ! -type l \( -perm -0002 -o \( ! -user "$CONSOLE_USER" ! -user root \) \
    -o \( -perm -0020 ! -group "$CONSOLE_USER" ! -group root \) \) -print -quit)
  [ -z "$ww" ] || stop "Another account can change $ww in $BASE."
  acl_f=$(getfacl -R -P -s -p -- "$BASE" 2>/dev/null | sed -n 's/^# file: //p' | head -n 1)
  [ -z "$acl_f" ] || stop "$acl_f in $BASE has an access list: another account may change it."
  TSX_CLI=$BASE/app/node_modules/tsx/dist/cli.mjs
  [ -f "$TSX_CLI" ] || stop "The release has no $TSX_CLI."
  say "The code in $BASE is the checked release."
  say "strong-setup --user $CONSOLE_USER, as root. About 1 minute."
  (cd "$BASE/app" && env -i HOME=/root USER=root LOGNAME=root LANG=C.UTF-8 TSX_DISABLE_CACHE=1 \
    PATH="$BASE/node/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    "$BASE/node/bin/node" "$TSX_CLI" bin/choibot.ts strong-setup --user "$CONSOLE_USER" </dev/null 2>&1) | tee -a "$LOG" | sed -u 's/^/    | /'
  ss_rc=${PIPESTATUS[0]}
  [ "$ss_rc" = 0 ] || stop "strong-setup stopped (code $ss_rc). The lines above say why. Run this again after the repair."
  date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE/strong-done"
  STRONG_DONE=1
  HALT=0
  disk_mark
fi

# ---- 14. The updater ------------------------------------------------------------------------------
step "The updater"
# Root's updater of the local app (deploy/local/choibot-local-update) comes from the checked release
# of step 8, and it puts itself in place (--set-up): the program, the release rules (the parser PY of
# this file), root's settings file /etc/choibot/local-update.conf with the address of the release
# index, and its units. The console writes the ask file /run/choibot-update/ask and reads
# /var/lib/choibot-update/status.json.
updater_step() {
  set -- --set-up --engine "$ENGINE" --release-index "$INDEX_URL" --port "$PORT"
  [ -z "$DISK" ] || set -- "$@" --data-disk "$DISK"
  if [ "$DRY" = 1 ]; then
    would "unpack app/deploy/local of the checked release $REL/$REL_FILE in $STATE/updater-new (root's), and run its choibot-local-update $*"
    return 0
  fi
  rm -rf -- "$STATE/updater-new"
  install -d -o root -g root -m 0700 "$STATE/updater-new" || stop "Could not make $STATE/updater-new."
  tar -xzf "$REL/$REL_FILE" -C "$STATE/updater-new" --no-same-owner --no-same-permissions app/deploy/local 2>>"$LOG" \
    && [ -f "$STATE/updater-new/app/deploy/local/choibot-local-update" ] \
    || stop "The checked release $REL/$REL_FILE has no updater of the local app (app/deploy/local/choibot-local-update)."
  say "choibot-local-update $*"
  bash "$STATE/updater-new/app/deploy/local/choibot-local-update" "$@" </dev/null 2>&1 | tee -a "$LOG" | sed -u 's/^/    | /'
  [ "${PIPESTATUS[0]}" = 0 ] || stop "The updater could not be set up. The lines above say why." "Run this again after the repair."
  rm -rf -- "$STATE/updater-new"
}
updater_step

# ---- 15. The edition ------------------------------------------------------------------------------
step "The edition"
if [ "$(cat "$(R "$EDITION_FILE")" 2>/dev/null)" = "$EDITION" ]; then
  say "$EDITION_FILE says $EDITION."
elif [ "$DRY" = 1 ]; then
  would "write $EDITION_FILE: $EDITION"
else
  e_tmp=$(mktemp) && printf '%s\n' "$EDITION" >"$e_tmp" || stop "No temporary file."
  act "write $EDITION_FILE: $EDITION" install -o root -g root -m 0644 -T -- "$e_tmp" "$EDITION_FILE"
  rm -f -- "$e_tmp"
fi
set_env CHOIBOT_EDITION "$EDITION" || say "CHOIBOT_EDITION=$EDITION is set."

# ---- 16. The first start --------------------------------------------------------------------------
# The host tool made a claim value and keeps it; the guest gets its SHA-256 only. The console's
# first-start takes it: the first device comes in with the claim link that the host tool opens.
step "The first start"
FS_FAIL=''
if [ -z "$CLAIM" ]; then
  say "No --claim-hash: no first-start file. \`choibot pair\` in the guest gives the code of the first device."
elif [ "$(cat "$(R "$STATE/first-start.sha256")" 2>/dev/null)" = "$CLAIM" ]; then
  say "This claim was taken by a former run."
elif [ "$DRY" = 1 ]; then
  would "write $FIRST_START (root, readable by $CONSOLE_USER): the claim's SHA-256, valid for 1 hour"
  would "run choibot first-start $FIRST_START as $CONSOLE_USER"
else
  fs_tmp=$(mktemp) || stop "No temporary file."
  printf '{"v":1,"claim":{"sha256":"%s","expiresAt":%s}}\n' "$CLAIM" "$(( $(date +%s) * 1000 + 3600000 ))" >"$fs_tmp"
  act "write $FIRST_START (root, readable by $CONSOLE_USER)" install -o root -g "$CONSOLE_NUM" -m 0640 -T -- "$fs_tmp" "$FIRST_START"
  rm -f -- "$fs_tmp"
  fs_out=$(as_console "$BASE/bin/choibot" first-start "$FIRST_START" </dev/null 2>&1)
  fs_rc=$?
  printf '%s\n' "$fs_out" >>"$LOG"
  if [ "$fs_rc" = 0 ]; then
    (umask 027 && printf '%s\n' "$CLAIM" >"$STATE/first-start.sha256" && chmod 0640 "$STATE/first-start.sha256")
    say "The console takes the claim: the host tool's link pairs the first device."
  else
    FS_FAIL=$(printf '%s\n' "$fs_out" | grep -m1 . | sed 's/^✖ *//')
    warn "The first start was refused: ${FS_FAIL:-code $fs_rc}"
  fi
fi

# ---- 17. The console starts -----------------------------------------------------------------------
step "The console starts"
http_code() { curl --proto '=http' -s -o /dev/null --max-time 5 -w '%{http_code}' "$1" 2>/dev/null || true; }
# On WSL, the settings of step 6 are in force again before the console starts (or runs on).
if [ "$ENGINE" = wsl ] && [ "$W_RESTART" = 0 ]; then
  w_now=$(wsl_start) || exit 1
  w_why=''
  if ! cmp -s -- "$HERE/wsl.conf" "$(R /etc/wsl.conf)"; then w_why="/etc/wsl.conf is not the file of this set-up"
  elif [ "$(cat "$(R "$WSL_MARK")" 2>/dev/null)" = "$w_now" ]; then w_why="the guest did not restart after /etc/wsl.conf was written"
  else
    w_drives=$(wsl_drives)
    [ -z "$w_drives" ] || w_why="a drive of Windows is mounted ($w_drives)"
  fi
  if [ -n "$w_why" ]; then
    HALT=1
    stop "The WSL settings are not in force: $w_why." "The console does not start. Run this set-up again; with no change, make a new guest."
  fi
  say "The WSL settings are in force: no drive of Windows is mounted."
fi
if [ "$DRY" = 1 ]; then
  [ -f "$(R "/var/lib/systemd/linger/$CONSOLE_USER")" ] || would "turn on linger for $CONSOLE_USER: its services start the console"
  would "check: the page answers on 127.0.0.1:$PORT, and only on 127.0.0.1"
  would "check: sshd -t passes, and the rule file of strong-setup denies SSH to $AGENT_USER and $CHIEF_USER only"
  say "The dry run ends here: nothing changed."
  exit 0
fi
if [ ! -f "/var/lib/systemd/linger/$CONSOLE_USER" ]; then
  act "turn on linger for $CONSOLE_USER: its services start the console" loginctl enable-linger "$CONSOLE_USER"
fi
wait_bus
pg_n=0
until [ "$(http_code "http://127.0.0.1:$PORT/api/version")" = 200 ]; do
  pg_n=$((pg_n + 1))
  [ "$pg_n" -le 120 ] || stop "The console does not answer on 127.0.0.1:$PORT after 120 s." "Its log: journalctl --user -u choibot (as $CONSOLE_USER)."
  sleep 1
done
# Each listening socket of choibot is on the loopback: none on an address of the guest's network.
open=$(ss -Hltne 2>/dev/null | grep -E "(^| )uid:$CONSOLE_NUM( |$)" | awk '{print $4}' | grep -v -E '^(127\.0\.0\.1|\[::1\]|\[::ffff:127\.0\.0\.1\]):[0-9]+$' | head -n 3)
[ -z "$open" ] || stop "The console's account listens on an address other than the loopback: $(printf '%s' "$open" | tr '\n' ' ')"
say "The page answers on 127.0.0.1:$PORT; $CONSOLE_USER listens on the loopback only."
# The engine's own SSH access stays: the rule file of strong-setup denies the two agent accounts and
# nothing more, and sshd accepts the whole set of rules.
if command -v sshd >/dev/null 2>&1; then
  # The SSH service makes this folder at its start; with a start at the first connection it can be missing.
  [ -d /run/sshd ] || install -d -o root -g root -m 0755 /run/sshd
  sshd -t >>"$LOG" 2>&1 || stop "sshd -t fails: the SSH settings of the guest are not valid. The log: $LOG"
  rule=$(grep -v -E '^[[:space:]]*(#|$)' /etc/ssh/sshd_config.d/choibot-agents.conf 2>/dev/null)
  [ "$rule" = "DenyUsers $AGENT_USER $CHIEF_USER" ] || stop "The SSH rule file of strong-setup is not the one this script knows: ${rule:-(none)}."
  say "SSH: sshd -t passes; only $AGENT_USER and $CHIEF_USER are denied."
else
  say "No SSH server in this guest."
fi
if [ -n "$FS_FAIL" ]; then
  printf '! The set-up is done, but the first start was refused: %s\n' "$FS_FAIL"
  exit 4
fi
say "$NAME is set up: strong protection on, the edition $EDITION, the console on 127.0.0.1:$PORT."
exit 0
