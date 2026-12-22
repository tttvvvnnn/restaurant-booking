#!/usr/bin/env bash
set -euo pipefail
# Compare the entire push. A first push without an available base rebuilds all.
before="$1"
after="$2"
all='["beer-bar","restaurant","chooser"]'
if ! git cat-file -e "$before^{commit}" 2>/dev/null; then printf '%s\n' "$all"; exit; fi
changes="$(git diff --no-renames --name-only "$before" "$after")"
declare -A sites=()
while IFS= read -r path; do
  case "$path" in
    websites/beer-bar/*) sites[beer-bar]=1 ;;
    websites/restaurant/*) sites[restaurant]=1 ;;
    websites/chooser/*) sites[chooser]=1 ;;
    websites/*|deploy/public-sites/*|.github/workflows/public-sites.yml)
      printf '%s\n' "$all"; exit ;;
  esac
done <<< "$changes"
printf '%s\n' "${!sites[@]}" | jq -Rsc 'split("\n") | map(select(length>0)) | sort'
