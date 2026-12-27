#!/usr/bin/env bash
set -euo pipefail
umask 077

root="${REST_BOT_HOME:-$HOME/rest-bot}"
release_id="${1:?Pass the release ID}"
[[ "$release_id" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]]
release="$root/releases/$release_id"
mkdir -p "$release" "$root/backups"

exec 9>"$root/deploy.lock"
flock -x 9
tar -xf "$root/upload-$release_id.tar" -C "$release"

staging_intake_args=()
staging_preview=false
staging_deployment=false
publisher_enabled=false
CMS_PRODUCTION_PUBLISHER_APPROVED=0
publisher_services() {
  [[ "$publisher_enabled" == true && -f "$1/compose.staging-publisher.yml" && -f "$1/publisher.env" ]]
}
preview_services() {
  [[ "$staging_preview" == true && -f "$1/compose.staging-preview.yml" && -f "$1/preview.env" ]]
}
compose_release() {
  local dir="$1"
  shift
  (
    # shellcheck source=/dev/null
    source "$dir/images.env"
    export API_IMAGE WEB_IMAGE
    local preview_args=()
    if preview_services "$dir"; then
      source "$dir/preview.env"
      [[ "$PREVIEW_IMAGE" =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+/cms-preview@sha256:[a-f0-9]{64}$ ]]
      export PREVIEW_IMAGE
      export CMS_PREVIEW_CONTENT="$root/public-sites/content"
      export CMS_PREVIEW_USER="$(id -u):$(id -g)"
      [[ "$CMS_PREVIEW_USER" != 0:* ]]
      preview_args=(-f "$dir/compose.staging-preview.yml")
    fi
    local publisher_args=()
    if publisher_services "$dir"; then
      local publisher_reference
      publisher_reference="$(cat "$dir/publisher.env")"
      [[ "$publisher_reference" == PUBLISHER_IMAGE=* ]]
      PUBLISHER_IMAGE="${publisher_reference#PUBLISHER_IMAGE=}"
      [[ "$PUBLISHER_IMAGE" =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+/cms-publisher@sha256:[a-f0-9]{64}$ ]]
      export PUBLISHER_IMAGE
      export CMS_PRODUCTION_PUBLISHER_APPROVED
      export CMS_PUBLISHER_CONTENT="$root/public-sites/content"
      export CMS_PUBLISHER_USER="$(id -u):$(id -g)"
      [[ "$CMS_PUBLISHER_USER" != 0:* ]]
      publisher_args=(-f "$dir/compose.staging-publisher.yml")
    fi
    docker compose --env-file "$root/.env" -f "$dir/compose.yml" "${staging_intake_args[@]}" "${preview_args[@]}" "${publisher_args[@]}" "$@"
  )
}

runtime_images_match() (
  source "$release/images.env"
  local api_container web_container
  api_container="$(compose_release "$release" ps -q api)" || return 1
  web_container="$(compose_release "$release" ps -q web)" || return 1
  [[ "$(docker inspect --format '{{.Config.Image}}' "$api_container")" == "$API_IMAGE" &&
     "$(docker inspect --format '{{.Config.Image}}' "$web_container")" == "$WEB_IMAGE" ]]
)

check_freshness() {
  if [[ "$root" == "$HOME/rest-bot" ]]; then
    GH_TOKEN="$validation_token" GITHUB_REPOSITORY="$repository" \
      python3 "$release/release-promotion.py" latest "$official_tag" "$official_sha"
  fi
}

previous="$(readlink -f "$root/current" || true)"
configuration="$(docker compose --env-file "$root/.env" -f "$release/compose.yml" config --format json |
  python3 -c 'import json, sys; c = json.load(sys.stdin); print(c["name"]); print(c["services"]["api"]["environment"]["PUBLIC_URL"]); print(c["services"]["api"]["environment"].get("WEBSITE_INTAKE_MODE", "off"))')"
mapfile -t deployment <<< "$configuration"
case "$root" in
  "$HOME/rest-bot")
    [[ "${deployment[0]}" == restaurant-booking ]]
    python3 - "$release/release-version" "$previous/release-version" "${release_id%%-*}" <<'PY'
import re
import sys
from pathlib import Path

def identity(path):
    match = re.fullmatch(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*) ([a-f0-9]{40})\n",
                         Path(path).read_text())
    if not match:
        sys.exit("Invalid production release identity")
    return tuple(map(int, match.groups()[:3])), match[4]

candidate, sha = identity(sys.argv[1])
if sha != sys.argv[3]:
    sys.exit("Production bundle SHA does not match the release ID")
installed = Path(sys.argv[2])
if installed.exists():
    version, previous_sha = identity(installed)
    if candidate < version or (candidate == version and sha != previous_sha):
        sys.exit("Production already has a newer or conflicting official release")
PY
    IFS= read -r validation_token
    IFS= read -r api_reference < "$release/images.env"
    [[ "$api_reference" =~ ^API_IMAGE=ghcr\.io/([a-z0-9._-]+/[a-z0-9._-]+)/api@sha256:[a-f0-9]{64}$ ]]
    repository="${BASH_REMATCH[1]}"
    read -r official_tag official_sha < "$release/release-version"
    check_freshness
    if grep -qx 'CMS_PUBLISHER_ENABLED=1' "$root/.env"; then
      if ! grep -qx 'CMS_PRODUCTION_PUBLISHER_APPROVED=1' "$root/.env" ||
         ! grep -qx 'CMS_FULL_BACKUP=1' "$root/.env"; then
        echo "Production publisher requires explicit approval and full CMS backups" >&2
        exit 1
      fi
      CMS_PRODUCTION_PUBLISHER_APPROVED=1
      publisher_enabled=true
    fi
    ;;
  "$HOME/rest-bot-staging")
    [[ "${deployment[0]}" == restaurant-booking-staging ]]
    staging_deployment=true
    if [[ "${deployment[2]}" == synthetic ]]; then
      # Keep the overlay from this bundle when restoring a previous Compose file.
      intake_overlay="$release/compose.staging-intake.yml"
      if [[ ! -f "$intake_overlay" ]] ||
        ! docker network inspect restaurant-booking-staging-intake >/dev/null 2>&1; then
        echo "Synthetic intake requires the staging Compose overlay and the existing intake network" >&2
        exit 1
      fi
      staging_intake_args=(-f "$intake_overlay")
    fi
    if grep -qx 'CMS_PUBLISHER_ENABLED=1' "$root/.env"; then
      publisher_enabled=true

    fi
    if grep -qx 'CMS_PREVIEW_ENABLED=1' "$root/.env"; then
      staging_preview=true
      if ! preview_services "$release" ||
        [[ ! -d "$root/public-sites/content/bar" || ! -d "$root/public-sites/content/italia" ]]; then
        echo "CMS preview requires the preview bundle and both published content directories" >&2
        exit 1
      fi
    fi
    ;;
  *) exit 2 ;;
esac
if [[ "$publisher_enabled" == true ]]; then
  publisher_services "$release" || { echo "Verified publisher image and overlay are required" >&2; exit 1; }
  content="$root/public-sites/content"
  [[ "$(id -u)" != 0 && "$(realpath -e "$content")" == "$content" ]]
  for store in bar italia chooser; do
    path="$content/$store"
    [[ -d "$path" && ! -L "$path" && -O "$path" && -w "$path" ]] ||
      { echo "CMS store $store must exist and belong to the unprivileged deployment user" >&2; exit 1; }
    if [[ "$staging_deployment" == false ]]; then
      [[ "$(stat -c %a "$path")" == 700 ]] ||
        { echo "Production CMS store $store requires mode 0700" >&2; exit 1; }
    fi
  done
fi
public_url="${deployment[1]}"
[[ "$public_url" =~ ^https://[^/]+/?$ ]]

telegram_args=()
if docker compose --env-file "$root/.env" -f "$release/compose.yml" config --format json |
  python3 -c 'import json, sys; sys.exit(not bool(json.load(sys.stdin)["services"]["api"]["environment"]["BOT_TOKEN"]))'; then
  telegram_args=(--profile telegram)
fi
compose_release "$release" "${telegram_args[@]}" --profile maintenance pull
if [[ -f "$previous/compose.yml" ]]; then
  REST_BOT_HOME="$root" python3 "$release/backup.py" preflight
fi

stopped_containers=()
recover_before_migration() {
  local status=$? container running
  trap - EXIT INT TERM
  if (( status != 0 )); then
    for container in "${stopped_containers[@]}"; do
      if running="$(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null)"; then
        if [[ "$running" == false ]]; then
          docker start "$container" >/dev/null ||
            echo "Could not restart a service stopped by this deployment; check container status" >&2
        fi
      else
        echo "Could not verify a service interrupted by this deployment; check container status" >&2
      fi
    done
  fi
  exit "$status"
}
trap recover_before_migration EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stop_running() {
  local service="$1" ids container
  ids="$(docker ps -q --filter "label=com.docker.compose.project=${deployment[0]}" \
    --filter "label=com.docker.compose.service=$service")"
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    # Record before stop: Docker can stop a container even when the command fails.
    stopped_containers+=("$container")
    docker stop --time 25 "$container" >/dev/null
  done <<< "$ids"
}

if [[ "$staging_deployment" == true || "$publisher_enabled" == true ]]; then
  # The writer must not activate snapshots while the database is backed up or migrated.
  stop_running cms-publisher
fi
stop_running notifications
if [[ -f "$previous/compose.yml" ]]; then
  REST_BOT_HOME="$root" python3 "$release/backup.py" before
fi

if ! check_freshness; then
  echo "Freshness could not be verified; migration was not started" >&2
  exit 1
fi
unset validation_token
# Once migration is attempted, automatic worker recovery is unsafe.
trap - EXIT INT TERM
if ! compose_release "$release" run --rm migrate; then
  echo "Migration failed; notification delivery remains stopped" >&2
  exit 1
fi
targets=(db api web)
if preview_services "$release"; then targets+=(cms-preview); fi
if publisher_services "$release"; then targets+=(cms-publisher); fi
if compose_release "$release" up -d --wait --wait-timeout 120 "${targets[@]}" &&
   runtime_images_match &&
   curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 \
     --max-time 10 "${public_url%/}/api/health/live" &&
   curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 \
     --max-time 10 "${public_url%/}/api/health/ready"; then
  ln -sfn "$release" "$root/current"
  if (( ${#telegram_args[@]} )); then
    compose_release "$release" "${telegram_args[@]}" up -d --no-deps bot notifications ||
      echo "Telegram services need attention; booking API is ready" >&2
  fi
  if [[ "$root" == "$HOME/rest-bot" ]]; then
    compose_release "$release" exec -T api python -m app.notification_diagnostics ||
      echo "Production diagnostics need attention; booking API is ready" >&2
  fi
  exit 0
fi

if [[ -f "$previous/compose.yml" ]]; then
  echo "Release failed; restoring the previous API and web. Notification delivery remains stopped." >&2
  targets=(db api web)
  if preview_services "$previous"; then
    targets+=(cms-preview)
  elif preview_services "$release"; then
    compose_release "$release" stop cms-preview || echo "CMS preview did not stop; continuing API rollback" >&2
  fi
  if publisher_services "$previous"; then
    targets+=(cms-publisher)
  elif publisher_services "$release"; then
    compose_release "$release" stop cms-publisher || echo "CMS publisher did not stop; continuing API rollback" >&2
  fi
  compose_release "$previous" up -d --wait --wait-timeout 120 "${targets[@]}"
  if [[ "$staging_preview" == true ]]; then
    if curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 \
      --max-time 10 "${public_url%/}/api/health/ready"; then
      echo "Staging API readiness restored"
    else
      echo "Staging API readiness could not be restored" >&2
    fi
  fi
else
  compose_release "$release" --profile telegram stop "${targets[@]:1}" bot notifications
fi
exit 1
