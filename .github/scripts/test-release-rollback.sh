#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "$0")/../.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home"
root="$HOME/rest-bot"
mkdir -p "$root"
export REST_BOT_HOME="$root" PATH="$scratch:$PATH"
export MOCK_LOG="$scratch/calls" TEST_PROJECT=restaurant-booking
previous="$root/previous"
mkdir "$previous"
ln -s "$previous" "$root/current"
printf 'CMS_PREVIEW_ENABLED=1\n' > "$root/.env"
printf 'v0.2.0 %040d\n' 0 > "$previous/release-version"
touch "$previous/compose.yml"
printf 'API_IMAGE=previous-api\nWEB_IMAGE=previous-web\n' > "$previous/images.env"

cat > "$scratch/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MOCK_LOG"
case " $* " in
  *" config --format json "*) printf '{"name":"%s","services":{"api":{"environment":{"PUBLIC_URL":"https://synthetic.invalid","BOT_TOKEN":"synthetic","WEBSITE_INTAKE_MODE":"synthetic"}}}}\n' "$TEST_PROJECT" ;;
  *"pg_database_size"*) printf '1024' ;;
  *" psql "*) printf '0010_notification_health' ;;
  *" df -Pk "*) printf 'fs 9999999 1 9999998 1%% /' ;;
  *" pg_restore -U "*) cat > /dev/null ;;
  *" pg_dump "*) [[ "$TEST_MODE" != backup ]] && printf 'synthetic archive' ;;
  *" pg_restore -l "*) test "$(cat)" = 'synthetic archive' ;;
  *" run --rm migrate "*) [[ "$TEST_MODE" != migration ]] ;;
  *" ps -q api "*) printf 'api-container' ;;
  *" ps -q web "*) printf 'web-container' ;;
  *" inspect "*" api-container "*) printf 'ghcr.io/example/reservations/api@sha256:%064d' 1 ;;
  *" inspect "*" web-container "*)
    if [[ "$TEST_MODE" == digest ]]; then number=3; else number=2; fi
    printf 'ghcr.io/example/reservations/web@sha256:%064d' "$number" ;;
  *" stop cms-preview "*) [[ "$TEST_MODE" != preview_stop_failed ]] ;;
  *" app.notification_diagnostics "*) exit 1 ;; # Telegram degraded, public API healthy
esac
SH
cat > "$scratch/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MOCK_LOG"
if [[ "${*: -1}" == */api/health/ready ]]; then
  case "$TEST_MODE" in
    readiness) exit 1 ;;
    preview_rollback|preview_stop_failed|preview_previous)
      grep -q '^compose .*/previous/compose.yml .* up -d ' "$MOCK_LOG" ;;
    preview_unhealthy) exit 1 ;;
  esac
fi
SH
chmod +x "$scratch/docker" "$scratch/curl"

bundle="$scratch/bundle"
mkdir "$bundle"
touch "$bundle/compose.yml"
cp "$source_dir/deploy/backup.py" "$bundle/"
{
  printf 'API_IMAGE=ghcr.io/example/reservations/api@sha256:%064d\n' 1
  printf 'WEB_IMAGE=ghcr.io/example/reservations/web@sha256:%064d\n' 2
} > "$bundle/images.env"
cat > "$bundle/release-promotion.py" <<'PY'
import os
from pathlib import Path
path = Path(os.environ["MOCK_LOG"])
after_backup = " pg_dump " in path.read_text()
with path.open("a") as log:
    log.write("locked freshness check\n")
mode = os.environ["TEST_MODE"]
raise SystemExit(int(mode == "newer" or (mode == "newer_after_backup" and after_backup)))
PY

for mode in backup migration readiness digest newer newer_after_backup stale success; do
  export TEST_MODE="$mode"
  : > "$MOCK_LOG"
  sha="$(printf '%040d' 1)"
  id="$sha-1-1"
  version=v0.2.1
  [[ "$mode" != stale ]] || version=v0.1.9
  printf '%s %s\n' "$version" "$sha" > "$bundle/release-version"
  tar -cf "$root/upload-$id.tar" -C "$bundle" compose.yml images.env release-version release-promotion.py backup.py
  result=0
  printf '%s\n' synthetic-token | bash "$source_dir/deploy/release.sh" "$id" || result=$?
  if [[ "$mode" == success ]]; then
    [[ "$result" == 0 && "$(readlink -f "$root/current")" == "$root/releases/$id" ]]
  else
    [[ "$result" != 0 && "$(readlink -f "$root/current")" == "$previous" ]]
  fi
  python3 - "$mode" "$MOCK_LOG" <<'PY'
import sys
from pathlib import Path
mode, log = sys.argv[1:]
lines = Path(log).read_text().splitlines()
assert not any("cms-preview" in text or "cms-publisher" in text or "compose.staging-intake.yml" in text for text in lines), lines
if mode in {"newer", "stale"}:
    assert not any(" pull" in line or " migrate" in line for line in lines), lines
    assert ("locked freshness check" in lines) == (mode == "newer")
elif mode == "backup":
    assert any(" pg_dump " in line for line in lines)
    assert not any(" migrate" in line or " up -d " in line for line in lines)
elif mode == "newer_after_backup":
    assert sum("locked freshness check" in line for line in lines) == 2
    assert any(" pg_restore -l" in line for line in lines)
    assert not any(" migrate" in line or " up -d " in line for line in lines)
else:
    def line(match):
        return next(i for i, text in enumerate(lines) if match in text)
    assert line("locked freshness check") < line(" stop --timeout 25 notifications")
    assert line(" stop --timeout 25 notifications") < line(" pg_dump ") < line(" pg_restore -l") < line(" migrate")
    assert line(" pg_restore -U ") < line(" dropdb ") < line(" migrate")
    starts = [text for text in lines if " up -d " in text]
    if mode == "migration":
        assert not starts
    elif mode in {"readiness", "digest"}:
        assert len(starts) == 2 and "/previous/compose.yml" in starts[-1]
        assert all("notifications" not in text for text in starts)
    else:
        assert line("/api/health/ready") < line("up -d --no-deps bot notifications")
        assert line("up -d --no-deps bot notifications") < line("app.notification_diagnostics")
print("Deployment branch verified:", mode)
PY
done

root="$HOME/rest-bot-staging"
export REST_BOT_HOME="$root" TEST_PROJECT=restaurant-booking-staging
mkdir -p "$root/public-sites/content/"{bar,italia} "$root/previous"
previous="$root/previous"
ln -s "$previous" "$root/current"
printf 'CMS_PREVIEW_ENABLED=1\nCMS_PUBLISHER_ENABLED=1\n' > "$root/.env"
touch "$previous/compose.yml"
printf 'API_IMAGE=previous-api
WEB_IMAGE=previous-web
' > "$previous/images.env"
touch "$bundle/compose.staging-intake.yml" "$bundle/compose.staging-preview.yml" "$bundle/compose.staging-publisher.yml"
printf 'PREVIEW_IMAGE=ghcr.io/example/reservations/cms-preview@sha256:%064d
' 4 > "$bundle/preview.env"
printf 'PUBLISHER_IMAGE=ghcr.io/example/reservations/cms-publisher@sha256:%064d\n' 6 > "$bundle/publisher.env"
tar -cf "$root/upload-$id.tar" -C "$bundle" compose.yml compose.staging-intake.yml \
  compose.staging-preview.yml compose.staging-publisher.yml images.env preview.env publisher.env backup.py
for mode in preview_rollback preview_stop_failed preview_unhealthy preview_previous; do
  export TEST_MODE="$mode"
  : > "$MOCK_LOG"
  if [[ "$mode" == preview_previous ]]; then
    cp "$bundle/compose.staging-preview.yml" "$bundle/compose.staging-publisher.yml" "$previous/"
    printf 'PUBLISHER_IMAGE=ghcr.io/example/reservations/cms-publisher@sha256:%064d\n' 7 > "$previous/publisher.env"
    printf 'PREVIEW_IMAGE=ghcr.io/example/reservations/cms-preview@sha256:%064d
' 5 > "$previous/preview.env"
  fi
  if bash "$source_dir/deploy/release.sh" "$id" > "$scratch/rollback.log" 2>&1; then
    echo "Expected candidate deployment to fail" >&2
    exit 1
  fi
  [[ "$(readlink -f "$root/current")" == "$previous" ]]
  python3 - "$mode" "$MOCK_LOG" "$scratch/rollback.log" <<'PY'
import sys
from pathlib import Path
mode, path, output = sys.argv[1:]
lines = Path(path).read_text().splitlines()
starts = [i for i, line in enumerate(lines) if " up -d " in line]
assert len(starts) == 2, lines
candidate, restored = starts
assert "cms-preview" in lines[candidate] and "cms-publisher" in lines[candidate], lines
assert "/previous/compose.yml" in lines[restored], lines
assert all("compose.staging-intake.yml" in lines[i] for i in starts), lines
stops = [i for i, line in enumerate(lines) if " stop cms-preview" in line]
publisher_stops = [i for i, line in enumerate(lines) if " stop cms-publisher" in line]
if mode == "preview_previous":
    assert "/previous/compose.staging-preview.yml" in lines[restored] and not stops, lines
    assert "/previous/compose.staging-publisher.yml" in lines[restored] and not publisher_stops, lines
else:
    assert len(stops) == 1 and candidate < stops[0] < restored, lines
    assert "cms-preview" not in lines[restored] and "compose.staging-preview.yml" not in lines[restored], lines
    assert len(publisher_stops) == 1 and candidate < publisher_stops[0] < restored, lines
    assert "cms-publisher" not in lines[restored] and "compose.staging-publisher.yml" not in lines[restored], lines
assert any("/api/health/ready" in line for line in lines[restored + 1:]), lines
assert not any("up -d --no-deps bot notifications" in line for line in lines), lines
message = Path(output).read_text()
assert ("readiness could not be restored" if mode == "preview_unhealthy" else "readiness restored") in message
if mode == "preview_stop_failed":
    assert "continuing API rollback" in message
print("Staging preview rollback verified:", mode)
PY
done
