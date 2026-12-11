#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "$0")/../.." && pwd)"
root="$HOME/rest-bot"
# This harness is intended for a clean runner or a disposable local container.
mkdir -- "$root" || { echo "Use a clean test runner" >&2; exit 1; }
scratch="$(mktemp -d)"
trap 'rm -rf -- "$root" "$scratch"' EXIT
export REST_BOT_HOME="$root" PATH="$scratch:$PATH"
export MOCK_LOG="$scratch/calls"
previous="$root/previous"
mkdir "$previous"
ln -s "$previous" "$root/current"
: > "$root/.env"
printf 'v0.2.0 %040d\n' 0 > "$previous/release-version"
touch "$previous/compose.yml"
printf 'API_IMAGE=previous-api\nWEB_IMAGE=previous-web\n' > "$previous/images.env"

cat > "$scratch/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MOCK_LOG"
case " $* " in
  *" config --format json "*) printf '%s\n' '{"name":"restaurant-booking","services":{"api":{"environment":{"PUBLIC_URL":"https://synthetic.invalid","BOT_TOKEN":"synthetic"}}}}' ;;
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
  *" app.notification_diagnostics "*) exit 1 ;; # Telegram degraded, public API healthy
esac
SH
cat > "$scratch/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MOCK_LOG"
[[ "$TEST_MODE" != readiness || "${*: -1}" != */api/health/ready ]]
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
