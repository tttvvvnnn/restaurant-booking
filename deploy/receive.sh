#!/usr/bin/env bash
set -euo pipefail
umask 077

release_id="${1:?Pass the release ID}"
registry_user="${2:?Pass the registry login}"
deployment="${3:?Pass the deployment directory}"
[[ "$release_id" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]]
[[ "$registry_user" =~ ^[a-zA-Z0-9-]+$ ]]
[[ "$deployment" == rest-bot || "$deployment" == rest-bot-staging ]]
export REST_BOT_HOME="$HOME/$deployment"
archive="$REST_BOT_HOME/upload-$release_id.tar"

export DOCKER_CONFIG
DOCKER_CONFIG="$(mktemp -d)"
trap 'rm -f -- "$DOCKER_CONFIG/config.json" "$DOCKER_CONFIG/release.sh"; rmdir -- "$DOCKER_CONFIG"' EXIT
IFS= read -r registry_token
[[ -n "$registry_token" ]]
printf '%s\n' "$registry_token" | docker login ghcr.io -u "$registry_user" --password-stdin
tar -xOf "$archive" release.sh > "$DOCKER_CONFIG/release.sh"
printf '%s\n' "$registry_token" | bash "$DOCKER_CONFIG/release.sh" "$release_id"
[[ "$(readlink -f "$REST_BOT_HOME/current")" == "$REST_BOT_HOME/releases/$release_id" ]]
