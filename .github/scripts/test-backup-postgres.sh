#!/usr/bin/env bash
# Only a disposable PostgreSQL service, already migrated by CI.
set -euo pipefail
export TEST_PG="$1"
[[ "$TEST_PG" =~ ^[0-9a-f]{12,64}$ ]]
export REAL_DOCKER
REAL_DOCKER="$(command -v docker)"
[[ "$(docker inspect --format '{{.Config.Image}}' "$TEST_PG")" == postgres:16-alpine ]]
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$TEST_PG" | grep -Fxq 'POSTGRES_PASSWORD=ci-database'
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
source_dir="$(cd "$(dirname "$0")/../.." && pwd)"
export REST_BOT_HOME="$scratch/rest-bot-staging"
mkdir -p "$REST_BOT_HOME/current"
cp "$source_dir"/deploy/{backup.py,cms_backup.py,backup.sh,restore.sh} "$REST_BOT_HOME/current/"
cd "$REST_BOT_HOME/current"
cat > "$scratch/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == ps ]]; then exit 0; fi
[[ "$1" == compose && "$3" == "$REST_BOT_HOME/.env" && "$5" == "$REST_BOT_HOME/current/compose.yml" ]]
shift 5
if [[ "$1" == config ]]; then
  echo '{"name":"restaurant-booking-staging","services":{"api":{"environment":{}}}}'
  exit
fi
[[ "$1 $2 $3" == "exec -T db" ]]
shift 3
exec "$REAL_DOCKER" exec -i "$TEST_PG" "$@"
SH
chmod +x "$scratch/docker"
export PATH="$scratch:$PATH"
sql() { "$REAL_DOCKER" exec "$TEST_PG" psql -XqAt -v ON_ERROR_STOP=1 -U booking -d "$1" -c "$2"; }
sql booking "INSERT INTO staff(telegram_id, role, active) VALUES (770005, 'waiter', true)"
exec 9>"$REST_BOT_HOME/deploy.lock"
flock -x 9
bash backup.sh 9>&- > "$scratch/path" &
pid=$!
sleep 1
kill -0 "$pid"
[[ ! -s "$scratch/path" ]]
flock -u 9
wait "$pid"
archive="$(cat "$scratch/path")"
[[ -s "$archive" && "$archive" == "$REST_BOT_HOME"/backups/staging-daily-*.dump ]]
python3 backup.py verify "$archive"
bash restore.sh "$archive" booking_restore_rb05
[[ "$(sql booking_restore_rb05 'SELECT role FROM staff WHERE telegram_id=770005')" == waiter ]]
[[ "$(sql booking_restore_rb05 'SELECT version_num FROM alembic_version')" == "$(sql booking 'SELECT version_num FROM alembic_version')" ]]
if bash restore.sh "$archive" booking; then exit 1; fi
if bash restore.sh "$archive" booking_restore_rb05; then exit 1; fi
cp "$archive" "$scratch/$(basename "$archive")"
printf bad >> "$scratch/$(basename "$archive")"
if python3 backup.py verify "$scratch/$(basename "$archive")"; then exit 1; fi
if python3 backup.py verify "$scratch/$(basename "$archive")" --legacy-revision wrong; then exit 1; fi
cp "$archive" "$scratch/legacy.dump"
if python3 backup.py verify "$scratch/legacy.dump" --legacy-revision wrong; then exit 1; fi
[[ "$(sql booking "SELECT count(*) FROM pg_database WHERE datname LIKE 'booking_verify_%'")" == 0 ]]
sql booking "DELETE FROM staff WHERE telegram_id=770005"
"$REAL_DOCKER" exec "$TEST_PG" dropdb -U booking booking_restore_rb05
echo 'PostgreSQL backup, deployment lock, migration, synthetic row, integrity and cleanup verified'

# Exercise the standard full backup and verify the actual dumped database.
for site in bar italia chooser; do
  mkdir -p "$REST_BOT_HOME/public-sites/content/$site/media"
  printf '%s\n' "$site" > "$REST_BOT_HOME/public-sites/content/$site/media/sample"
done
for site in beer-bar restaurant chooser; do
  mkdir -p "$REST_BOT_HOME/public-sites/$site"
  touch "$REST_BOT_HOME/public-sites/$site/rollout.lock"
done
printf 'CMS_FULL_BACKUP=1\n' > "$REST_BOT_HOME/.env"
full="$(bash backup.sh)"
[[ -f "$archive" && -s "$full" && "$full" == "$REST_BOT_HOME"/backups/staging-cms-daily-*.tar ]]
python3 backup.py extract-cms "$full" "$scratch/isolated"
[[ -s "$scratch/isolated/database.dump" ]]
for site in bar italia chooser; do
  cmp "$REST_BOT_HOME/public-sites/content/$site/media/sample" "$scratch/isolated/content/$site/media/sample"
done
[[ "$(sql booking "SELECT count(*) FROM pg_database WHERE datname LIKE 'booking_verify_%'")" == 0 ]]
