#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ $# -gt 0 ]]; then
  echo "Use REST_BOT_HOME to select the environment. Archives go to its backups/ directory." >&2
  exit 2
fi
exec python3 "$(dirname "$0")/backup.py" daily "$@"
