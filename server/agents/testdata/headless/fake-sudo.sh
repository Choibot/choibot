#!/bin/bash
# server/agents/testdata/headless/fake-sudo.sh — a stand-in for sudo in the tests of the helper
# transport. It never changes uid. Use: a link to it in a test folder that holds
#   keep             the env_keep names, one per line (terminal.ts SUDO_ENV_KEEP)
#   agent-exec.conf  the conf of the fake helper
# It checks "-n -u #<our uid>", then runs the command as sudo does with our sudoers line: env_reset,
# then the env_keep keys that the caller has.
here=${0%/*}
if [[ $1 != -n || $2 != -u || $3 != "#$(/usr/bin/id -u)" ]]; then
  echo "fake sudo: bad argv" >&2
  exit 1
fi
shift 3
kept=()
while IFS= read -r k; do
  [[ -n $k && ${!k@a} == *x* ]] && kept+=("$k=${!k}") # exported only (bash sets TERM=dumb itself)
done < "$here/keep"
exec /usr/bin/env -i CHOIBOT_AGENT_EXEC_CONF="$here/agent-exec.conf" "${kept[@]}" "$@"
