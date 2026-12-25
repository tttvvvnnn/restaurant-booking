#!/usr/bin/env bash
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/release.sh"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export HOME="$work/home" MOCK="$work/mock"
export PATH="$work/bin:$PATH"
mkdir -p "$HOME/rest-bot-staging/public-sites/content/bar" "$MOCK" "$work/bin"
root="$HOME/rest-bot-staging/public-sites"
touch "$HOME/rest-bot-staging/.env"
printf '%s\n' 'CMS publication sentinel' > "$root/content/bar/published.json"
cat > "$root/routes.env" <<'ENV'
BAR_URL=https://test.bar.tvpngate.cc/
ITALIA_URL=https://test.rest.tvpngate.cc/
CHOOSER_URL=https://test.page.tvpngate.cc/
PUBLIC_BIND=127.0.0.1
ENV
cat > "$work/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -e
echo "$*" >> "$MOCK/docker.calls"
case "$1" in
 login) read -r token ;;
 pull|stats|inspect) ;;
 network)
   [[ "$*" == "network inspect --format "*restaurant-booking-staging-intake ]]
   test -f "$MOCK/network-members"
   cat "$MOCK/network-members"
   ;;
 image) [[ "$*" != *--format* ]] || { hash="${@: -1}"; hash="${hash##*:}"; echo "${hash:0:40}"; } ;;
 container) test -f "$MOCK/revision" ;;
 rm) rm -f "$MOCK/revision" ;;
 run) for arg in "$@"; do case "$arg" in SITE_REVISION=*) echo "${arg#SITE_REVISION=}" > "$MOCK/revision";; esac; done ;;
 *) exit 99 ;;
esac
MOCK
cat > "$work/bin/curl" <<'MOCK'
#!/usr/bin/env bash
set -e
revision="$(cat "$MOCK/revision")"
component=beer-bar
robots='noindex, nofollow'
status='200 OK'
if [[ -f "$MOCK/fault" ]]; then
  read -r candidate endpoint fault < "$MOCK/fault"
  if [[ "$revision" == "$candidate" && "${@: -1}" == "$endpoint" ]]; then
    case "$fault" in
      wrong-site) component=restaurant ;;
      redirect) status='302 Found' ;;
      wrong-sha) revision="${revision/2/a}" ;;
      wrong-robots) robots='index, follow' ;;
      missing-component) component= ;;
      duplicate-component) duplicate=true ;;
      informational-only)
        printf 'HTTP/2 103\r\nX-Site-Component: %s\r\n\r\n' "$component"
        component=
        ;;
      unavailable) exit 22 ;;
      network-lost) rm -f "$MOCK/network-members"; exit 22 ;;
      *) exit 99 ;;
    esac
  fi
fi
printf 'HTTP/1.1 %s\r\n' "$status"
if [[ "$status" == 302* ]]; then printf 'Location: /elsewhere\r\n'; fi
if [[ -n "$component" ]]; then printf 'x-site-component: %s\r\n' "$component"; fi
if [[ "${duplicate:-false}" == true ]]; then printf 'X-Site-Component: restaurant\r\n'; fi
printf 'X-Site-Revision: %s\r\nX-Robots-Tag: %s\r\n\r\n' "$revision" "$robots"
MOCK
printf '#!/usr/bin/env bash\nexit 0\n' > "$work/bin/sleep"
# Git Bash has no flock/free. Test locking semantics in Linux CI.
if ! command -v flock >/dev/null; then cp "$work/bin/sleep" "$work/bin/flock"; fi
if ! command -v free >/dev/null; then cp "$work/bin/sleep" "$work/bin/free"; fi
chmod +x "$work/bin/"*
first="$(printf '%040d' 1)"; first="${first//0/1}"
second="${first//1/2}"
base='ghcr.io/tttvvvnnn/restaurant-booking/public-beer-bar@sha256:'
image1="$base$first${first:0:24}"
image2="$base$second${second:0:24}"
deploy() { printf 'synthetic-token\n' | bash "$script" deploy beer-bar "$1" "$2" "$3" "$4" synthetic; }
if deploy "${image1/tttvvvnnn/tttvvnnn}" "$first" 1 1; then
  echo 'An image from the wrong GHCR repository was accepted' >&2
  exit 1
fi
[[ ! -e "$MOCK/docker.calls" ]]
deploy "$image1" "$first" 1 1
[[ "$(cat "$MOCK/revision")" == "$first" ]]
[[ "$(cat "$root/beer-bar/current")" == "$image1 $first" ]]
for endpoint in http://127.0.0.1:28401/ https://test.bar.tvpngate.cc/; do
  for fault in wrong-site redirect wrong-sha wrong-robots missing-component duplicate-component informational-only unavailable; do
    printf '%s %s %s\n' "$second" "$endpoint" "$fault" > "$MOCK/fault"
    if deploy "$image2" "$second" 2 1 > "$MOCK/rollout.log" 2>&1; then
      echo "Broken release was accepted: $fault at $endpoint" >&2
      exit 1
    fi
    grep -Fx "beer-bar restored $first" "$MOCK/rollout.log"
    [[ "$(cat "$MOCK/revision")" == "$first" ]]
    [[ "$(cat "$root/beer-bar/current")" == "$image1 $first" ]]
    [[ "$(cat "$root/beer-bar/automatic")" == '1 1' ]]
    [[ ! -e "$root/beer-bar/previous" ]]
  done
done
rm "$MOCK/fault"
deploy "$image2" "$second" 2 2
[[ "$(cat "$MOCK/revision")" == "$second" ]]
bash "$script" rollback beer-bar
[[ "$(cat "$MOCK/revision")" == "$first" ]]
# A stale run cannot undo the operator's rollback.
deploy "$image2" "$second" 2 1
[[ "$(cat "$MOCK/revision")" == "$first" ]]
! grep -Eq '\b(postgres|telegram|restaurant-booking-staging)\b' "$MOCK/docker.calls"
grep -q '/content/bar:ro' "$MOCK/docker.calls"
intake_env="$root/beer-bar/booking-intake.env"
printf 'WEBSITE_SITE_INTAKE_MODE=off\n' > "$intake_env"
chmod 600 "$intake_env"
# Git Bash cannot represent POSIX file modes. Linux CI checks the real mode.
if [[ "$(uname -s)" == MINGW* ]]; then
  printf '#!/usr/bin/env bash\necho 600\n' > "$work/bin/stat"
  chmod +x "$work/bin/stat"
fi
deploy "$image2" "$second" 3 1
[[ $(grep -c '^network inspect' "$MOCK/docker.calls" || true) == 0 ]]
[[ $(grep -c '^run .* --network' "$MOCK/docker.calls" || true) == 0 ]]
printf 'WEBSITE_SITE_INTAKE_MODE=synthetic\n' > "$intake_env"
deploy "$image1" "$first" 4 1
[[ "$(cat "$MOCK/revision")" == "$first" ]]
[[ $(grep -c '^run .* --network' "$MOCK/docker.calls" || true) == 0 ]]
touch "$MOCK/network-members"
deploy "$image2" "$second" 5 1
[[ $(grep -c '^run .* --network' "$MOCK/docker.calls" || true) == 0 ]]
printf 'restaurant-booking-staging-api-1\n' > "$MOCK/network-members"
deploy "$image1" "$first" 6 1
grep '^run .*--env-file .* --network restaurant-booking-staging-intake' "$MOCK/docker.calls" >/dev/null
printf '%s %s network-lost\n' "$second" https://test.bar.tvpngate.cc/ > "$MOCK/fault"
if deploy "$image2" "$second" 7 1 > "$MOCK/rollout.log" 2>&1; then
  echo 'Broken release was accepted after the intake network disappeared' >&2
  exit 1
fi
grep -Fx "beer-bar restored $first" "$MOCK/rollout.log"
[[ "$(cat "$MOCK/revision")" == "$first" ]]
[[ $(grep '^run ' "$MOCK/docker.calls" | tail -1) != *--network* ]]
rm "$MOCK/fault"
bash "$script" rollback beer-bar
[[ "$(cat "$MOCK/revision")" == "$second" ]]
[[ $(grep '^run ' "$MOCK/docker.calls" | tail -1) != *--network* ]]

echo 'Release, smoke failures, automatic and manual rollback, intake network gating and stale-run guard passed.'

# A redeploy/rollback must keep the CMS-owned content directory, never reseed it.
[[ "$(cat "$root/content/bar/published.json")" == 'CMS publication sentinel' ]]
if grep -F 'tools/content.mjs seed' "$MOCK/docker.calls"; then
  echo 'A site redeploy attempted to seed over published content' >&2
  exit 1
fi
