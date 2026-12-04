#!/usr/bin/env bash
set -euo pipefail
umask 077

release_id="${1:?Pass the release ID}"
registry_user="${2:?Pass the registry login}"
[[ "$release_id" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]]
[[ "$registry_user" =~ ^[a-zA-Z0-9-]+$ ]]
archive="$HOME/rest-bot/upload-$release_id.tar"

export DOCKER_CONFIG
DOCKER_CONFIG="$(mktemp -d)"
trap 'rm -f -- "$DOCKER_CONFIG/config.json" "$DOCKER_CONFIG/release.sh"; rmdir -- "$DOCKER_CONFIG"' EXIT
docker login ghcr.io -u "$registry_user" --password-stdin
tar -xOf "$archive" release.sh > "$DOCKER_CONFIG/release.sh"
bash "$DOCKER_CONFIG/release.sh" "$release_id" < /dev/null
[[ "$(readlink -f "$HOME/rest-bot/current")" == "$HOME/rest-bot/releases/$release_id" ]]
