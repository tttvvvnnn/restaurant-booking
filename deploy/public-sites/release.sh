#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root="$HOME/rest-bot-staging/public-sites"
operation="${1:?deploy, rollback or status}"
site="${2:?site}"
case "$site" in
  beer-bar) port=28401; venue=bar; url_key=BAR_URL ;;
  restaurant) port=28402; venue=italia; url_key=ITALIA_URL ;;
  chooser) port=28403; venue=; url_key=CHOOSER_URL ;;
  *) exit 2 ;;
esac
test -f "$HOME/rest-bot-staging/.env"
config="$root/routes.env"
read_setting() {
  local line
  line="$(grep -x "$1=.*" "$config")"
  [[ "$line" != *$'\n'* ]]
  printf '%s' "${line#*=}"
}
bar="$(read_setting BAR_URL)"
italia="$(read_setting ITALIA_URL)"
chooser="$(read_setting CHOOSER_URL)"
for url in "$bar" "$italia" "$chooser"; do
  [[ "$url" =~ ^https://[a-z0-9][a-z0-9.-]*\.tvpngate\.cc/$ ]] || { echo "Invalid public staging URL" >&2; exit 2; }
done
[[ "$bar" != "$italia" && "$bar" != "$chooser" && "$italia" != "$chooser" ]]
bind="$(read_setting PUBLIC_BIND)"
[[ "$bind" == 127.0.0.1 || "$bind" == 172.29.0.1 ]]
case "$url_key" in BAR_URL) external="$bar";; ITALIA_URL) external="$italia";; CHOOSER_URL) external="$chooser";; esac

name="rest-public-staging-$site"
state="$root/$site"
mkdir -p "$state" "$root/content"
exec 9>"$state/rollout.lock"
flock -x 9
local_url="http://$bind:$port/"
image_prefix="ghcr.io/tttvvvnnn/restaurant-booking/public-$site"
base_mount="$root/content"
mount_point="/content"
if [[ -n "$venue" ]]; then
  base_mount="$base_mount/$venue"
  mount_point="/content/$venue"
  mkdir -p "$base_mount"
fi
uid="$(id -u):$(id -g)"

valid_release() {
  if [[ "$1" == "$image_prefix"@sha256:* && "${1##*@sha256:}" =~ ^[0-9a-f]{64}$ && "$2" =~ ^[0-9a-f]{40}$ ]]; then
    return 0
  fi
  echo "$site: expected a digest under $image_prefix and a 40-character revision" >&2
  return 1
}
smoke() {
  local url="$1" revision="$2" headers
  headers="$(curl --disable --fail --silent --show-error --max-time 8 -D - -o /dev/null "$url")" || return 1
  awk -v component="$site" -v revision="$revision" '
    /^HTTP\// {
      status = $2
      sub(/\r$/, "", status)
      # Start over for the final response after any proxy or informational response.
      for (key in count) delete count[key]
      for (key in value) delete value[key]
      next
    }
    /^[^:]+:/ {
      key = tolower(substr($0, 1, index($0, ":") - 1))
      field = substr($0, index($0, ":") + 1)
      sub(/\r$/, "", field)
      gsub(/^[ \t]+|[ \t]+$/, "", field)
      count[key]++
      value[key] = field
    }
    END {
      exit !(status == "200" &&
        count["x-site-component"] == 1 && value["x-site-component"] == component &&
        count["x-site-revision"] == 1 && ("sha:" value["x-site-revision"]) == ("sha:" revision) &&
        count["x-robots-tag"] == 1 && value["x-robots-tag"] == "noindex, nofollow")
    }
  ' <<< "$headers"
}
resources() {
  printf 'CPU logical: '; nproc
  uptime || true
  free -m || true
  df -Pm "$root" || true
  docker inspect --format 'restart_count={{.RestartCount}} memory_limit_bytes={{.HostConfig.Memory}}' "$name" 2>/dev/null || true
  docker stats --no-stream --format 'memory={{.MemUsage}} cpu={{.CPUPerc}}' "$name" 2>/dev/null || true
}
if [[ "$operation" == status ]]; then
  read -r current_image current_sha < "$state/current"
  valid_release "$current_image" "$current_sha"
  smoke "$local_url" "$current_sha"
  smoke "$external" "$current_sha"
  curl --fail --silent --show-error --max-time 8 -o /dev/null -w 'http=%{http_code} time=%{time_total} tls_verify=%{ssl_verify_result}\n' "$external"
  host="${external#https://}"; host="${host%/}"
  timeout 12 openssl s_client -servername "$host" -connect "$host:443" </dev/null 2>/dev/null |
    openssl x509 -noout -enddate -checkend 604800
  resources
  exit
fi

if [[ "$operation" == deploy ]]; then
  image="${3:?image digest}"
  revision="${4:?revision}"
  number="${5:?workflow run number}"
  attempt="${6:?workflow run attempt}"
  login="${7:?registry user}"
  [[ "$login" =~ ^[a-zA-Z0-9-]+$ && "$number" =~ ^[1-9][0-9]{0,11}$ && "$attempt" =~ ^[1-9][0-9]{0,8}$ ]]
  valid_release "$image" "$revision"
  if [[ -f "$state/automatic" ]]; then
    read -r previous_number previous_attempt < "$state/automatic"
    if (( number < previous_number || (number == previous_number && attempt <= previous_attempt) )); then
      echo "$site already received a newer workflow attempt"
      exit
    fi
  fi
  IFS= read -r token
  export DOCKER_CONFIG
  DOCKER_CONFIG="$(mktemp -d)"
  trap 'rm -f -- "$DOCKER_CONFIG/config.json"; rmdir -- "$DOCKER_CONFIG"' EXIT
  printf '%s\n' "$token" | docker login ghcr.io -u "$login" --password-stdin
  unset token
  docker pull "$image"
  [[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" == "$revision" ]]
  if [[ -n "$venue" && ! -f "$base_mount/published.json" && ! -f "$base_mount/previous.json" ]]; then
    docker run --rm --network none --user "$uid" -v "$base_mount:$mount_point" "$image" node tools/content.mjs seed "$venue"
  fi
elif [[ "$operation" == rollback ]]; then
  read -r image revision < "$state/previous"
  valid_release "$image" "$revision"
  docker image inspect "$image" >/dev/null
else
  exit 2
fi

old_image= old_sha=
if [[ -f "$state/current" ]]; then
  read -r old_image old_sha < "$state/current"
  valid_release "$old_image" "$old_sha"
fi
remove_site() {
  if docker container inspect "$name" >/dev/null 2>&1; then docker rm -f "$name" >/dev/null; fi
}
start_site() {
  local intake_env="$state/booking-intake.env" network=restaurant-booking-staging-intake members
  local -a intake_args=()
  if [[ -n "$venue" && -f "$intake_env" ]]; then
    if [[ -L "$intake_env" || ! -O "$intake_env" || "$(stat -c '%a' "$intake_env")" != 600 ]]; then
      echo "$site booking intake disabled: invalid configuration file permissions" >&2
    elif [[ "$(grep '^WEBSITE_SITE_INTAKE_MODE=' "$intake_env" || true)" == WEBSITE_SITE_INTAKE_MODE=synthetic ]]; then
      if members="$(docker network inspect --format '{{range .Containers}}{{println .Name}}{{end}}' "$network" 2>/dev/null)" &&
        grep -Fxq restaurant-booking-staging-api-1 <<< "$members"; then
        intake_args=(--env-file "$intake_env" --network "$network")
      else
        echo "$site booking intake disabled: staging API network unavailable" >&2
      fi
    fi
  fi
  docker run -d --init --name "$name" --restart unless-stopped --user "$uid" \
    --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:size=32m \
    --memory 512m --log-opt max-size=10m --log-opt max-file=3 \
    -p "$bind:$port:4321" -v "$base_mount:$mount_point:ro" \
    "${intake_args[@]}" \
    -e PUBLIC_STAGING=true -e SITE_REVISION="$2" \
    -e BAR_URL="$bar" -e ITALIA_URL="$italia" -e CHOOSER_URL="$chooser" "$1"
}
ready() {
  local i
  for i in {1..15}; do
    if smoke "$local_url" "$1" && smoke "$external" "$1"; then return 0; fi
    sleep 2
  done
  return 1
}
write_state() {
  local output="$1"
  shift
  printf '%s\n' "$*" > "$state/$output.tmp"
  mv -fT "$state/$output.tmp" "$state/$output"
}
exit_rollout() {
  local code=$?
  trap - EXIT INT TERM
  if [[ "$code" != 0 && "$switching" == true ]]; then
    echo "$site failed deployment, restoring the recorded release" >&2
    if remove_site && [[ -n "$old_image" ]]; then
      if start_site "$old_image" "$old_sha" && ready "$old_sha"; then
        echo "$site restored $old_sha"
      else
        echo "$site automatic rollback did not become healthy" >&2
      fi
    fi
  fi
  if [[ "$operation" == deploy ]]; then
    rm -f -- "$DOCKER_CONFIG/config.json"
    rmdir -- "$DOCKER_CONFIG" || true
  fi
  exit "$code"
}
switching=true
trap exit_rollout EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
remove_site
start_site "$image" "$revision"
ready "$revision"
if [[ -n "$old_image" && "$old_image" != "$image" ]]; then write_state previous "$old_image" "$old_sha"; fi
write_state current "$image" "$revision"
switching=false
if [[ "$operation" == deploy ]]; then write_state automatic "$number" "$attempt"; fi
resources
