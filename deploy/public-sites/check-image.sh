#!/usr/bin/env bash
set -euo pipefail
site="$1"
image="$2"
root="$(mktemp -d)"
name="public-image-smoke-$site"
cleanup() {
  local status=$?
  if (( status != 0 )); then docker logs --tail 50 "$name" >&2 || true; fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf -- "$root"
}
trap cleanup EXIT
case "$site" in
  beer-bar) venue=bar; other=italia.pdf ;;
  restaurant) venue=italia; other=bar.pdf ;;
  chooser) venue= ;;
  *) exit 2 ;;
esac
uid="$(id -u):$(id -g)"
if [[ -n "$venue" ]]; then
  docker run --rm --network none --user "$uid" -v "$root:/content" "$image" node tools/content.mjs seed "$venue"
  mkdir "$root/restored"
  tar -cf "$root/backup.tar" -C "$root" "$venue"
  tar -xf "$root/backup.tar" -C "$root/restored"
  docker run --rm --network none --user "$uid" --read-only -v "$root/restored:/content:ro" "$image" node tools/content.mjs verify "$venue"
else
  CONTENT_DIR="$root" npm run content -- seed
fi
docker run -d --name "$name" --user "$uid" --read-only --tmpfs /tmp:size=32m \
  -e PUBLIC_STAGING=true -e SITE_REVISION="$GITHUB_SHA" -v "$root:/content:ro" \
  -p 127.0.0.1::4321 "$image"
address="http://$(docker port "$name" 4321/tcp)"
status="$(curl --disable --retry 8 --retry-all-errors --retry-delay 1 --max-time 8 -fsS \
  "$address/" -D "$root/headers" -o "$root/html" -w '%{http_code}')"
[[ "$status" == 200 ]]
tr -d '\r' < "$root/headers" | awk -v site="$site" '
  tolower($1) == "x-site-component:" { count++; component = $2; fields = NF }
  END { exit !(count == 1 && fields == 2 && component == site) }
'
tr -d '\r' < "$root/headers" | grep -iqx 'X-Robots-Tag: noindex, nofollow'
tr -d '\r' < "$root/headers" | grep -iqx "X-Site-Revision: $GITHUB_SHA"
grep -q '<meta name="robots" content="noindex, nofollow"' "$root/html"
[[ "$(curl -sS -o /dev/null -w '%{http_code}' "$address/api/staff")" == 404 ]]
if [[ -n "$venue" ]]; then
  curl -fsS "$address/menu" -o "$root/menu"
  curl -fsS "$address/drinks" -o /dev/null
  pdf="$(grep -oE '/assets/[a-z]+\.pdf' "$root/menu" | head -n 1)"
  curl -fsS "$address$pdf" -o "$root/menu.pdf"
  head -c 5 "$root/menu.pdf" | grep -q '^%PDF-'
  [[ "$(curl -sS -o /dev/null -w '%{http_code}' "$address/assets/$other")" == 404 ]]
fi
docker restart "$name" >/dev/null
address="http://$(docker port "$name" 4321/tcp)"
curl --retry 8 --retry-all-errors --retry-delay 1 --max-time 8 -fsS "$address/" -o /dev/null
