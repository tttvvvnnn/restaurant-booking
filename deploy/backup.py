"""Host-side PostgreSQL backups. Only the optional S3 path needs GnuPG and AWS CLI."""
import argparse
import fcntl
import hashlib
import http.client
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
from urllib.parse import urlparse

MOSCOW = ZoneInfo("Europe/Moscow")
STAMP = "%Y%m%dT%H%M%S%fZ"
NAME = re.compile(r"(production|staging)-(daily|before)-(\d{8}T\d{12}Z)-([a-zA-Z0-9_]{1,64})-([a-f0-9]{64})\.dump")
PROJECTS = {"rest-bot": "restaurant-booking", "rest-bot-staging": "restaurant-booking-staging"}
MIB = 1024**2
CHECK_SQL = """
SELECT id, settings_version FROM venues LIMIT 0;
SELECT id, venue_id, starts_at, version FROM reservations LIMIT 0;
SELECT telegram_id, role FROM staff LIMIT 0;
SELECT reservation_id, occurred_at FROM audit_events LIMIT 0;
SELECT venue_id, phone FROM guests LIMIT 0;
SELECT key, due_at FROM notification_jobs LIMIT 0;
SELECT id FROM booking_closures LIMIT 0;
SELECT version_num FROM alembic_version;
"""


class BackupDiagnostic(Exception):
    """Fixed diagnostic text and numeric details safe for deployment logs."""


def now():
    return datetime.now(timezone.utc)


def check(condition):
    if not condition:
        raise ValueError("backup validation failed")


def run(cmd, **kwargs):
    result = subprocess.run(cmd, check=True, stderr=subprocess.DEVNULL,
                            stdout=kwargs.pop("stdout", subprocess.PIPE),
                            timeout=kwargs.pop("timeout", 3600), **kwargs)
    return result.stdout


def digest(path):
    with path.open("rb") as stream:
        value = hashlib.sha256()
        for block in iter(lambda: stream.read(MIB), b""):
            value.update(block)
        return value.hexdigest()


def commit(tmp, final):
    with tmp.open("rb") as stream:
        os.fsync(stream.fileno())
    os.replace(tmp, final)
    fd = os.open(final.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def obsolete(names, env, kind, cfg):
    entries = []
    for name in names:
        match = NAME.fullmatch(name)
        if match and match.group(1, 2) == (env, kind):
            date = datetime.strptime(match[3], STAMP).replace(tzinfo=timezone.utc).astimezone(MOSCOW)
            entries.append((date, name))
    entries.sort(reverse=True)
    if kind == "before":
        limit = int(cfg.get("before", 5))
        check(limit >= 1)
        return {name for _, name in entries[limit:]}
    keep = set()
    for key, default, fmt in (("daily", 7, "%Y-%m-%d"), ("weekly", 4, "%G-%V"), ("monthly", 3, "%Y-%m")):
        limit = int(cfg.get(key, default))
        check(limit >= 1)
        buckets = {}
        for date, name in entries:
            buckets.setdefault(date.strftime(fmt), name)
        keep.update(list(buckets.values())[:limit])
    return {name for _, name in entries} - keep


class Backup:
    def __init__(self, root):
        self.root = root.resolve(strict=True)
        self.project = PROJECTS[self.root.name]
        self.env = "staging" if self.root.name.endswith("-staging") else "production"
        self.directory = self.root / "backups"
        check(not self.directory.is_symlink())
        self.directory.mkdir(mode=0o700, exist_ok=True)
        self.directory.chmod(0o700)
        self.state = self.root / "backup-state.json"
        self.status = json.loads(self.state.read_text()) if self.state.exists() else {}
        config = self.root / "backup.json"
        self.cfg = json.loads(config.read_text()) if config.exists() else {}
        self.phase = "configuration"
        self.compose = ["docker", "compose", "--env-file", str(self.root / ".env"),
                        "-f", str(self.root / "current/compose.yml")]
        self.credentials = None

    def inspect(self):
        config = json.loads(run(self.compose + ["config", "--format", "json"], timeout=30))
        check(config["name"] == self.project)
        self.credentials = config["services"]["api"]["environment"]

    def db(self, *args, **kwargs):
        return run(self.compose + ["exec", "-T", "db", *args], **kwargs)

    def sql(self, target, query):
        return self.db("psql", "-XqAt", "-U", "booking", "-d", target, "-v", "ON_ERROR_STOP=1",
                       "-c", query).decode().strip()

    def space(self, estimate):
        reserve = int(self.cfg.get("min_free_mib", 1024)) * MIB
        if reserve <= 0:
            raise BackupDiagnostic("free-space: backup reserve must be positive")
        required = reserve + estimate
        available = shutil.disk_usage(self.directory).free
        if available < required:
            raise BackupDiagnostic(f"free-space: backup volume available {available} bytes; required {required} bytes")
        available = int(self.db("df", "-Pk", "/var/lib/postgresql/data").splitlines()[-1].split()[3]) * 1024
        if available < required:
            raise BackupDiagnostic(f"free-space: PostgreSQL volume available {available} bytes; required {required} bytes")

    def verify_backup_space(self):
        self.phase = "postgres"
        size = int(self.sql("booking", "SELECT pg_database_size(current_database())"))
        check(size > 0)
        self.phase = "free-space"
        self.space(size * 3)

    def restore(self, path, target=None, legacy_revision=None, *, validate_cms=False):
        match = NAME.fullmatch(path.name)
        if match:
            check(match[1] == self.env and match[5] == digest(path))
            revision = match[4]
        else:
            check(not path.name.startswith(("production-", "staging-")))
            check(legacy_revision and re.fullmatch(r"[a-zA-Z0-9_]{1,64}", legacy_revision))
            revision = legacy_revision
        check(target is None or re.fullmatch(r"booking_restore(_[a-z0-9]+)?", target))
        with path.open("rb") as stream:
            self.db("pg_restore", "-l", stdin=stream, stdout=subprocess.DEVNULL)
        database = target or "booking_verify_" + secrets.token_hex(10)
        self.db("createdb", "-U", "booking", "-T", "template0", database)
        keep = False
        try:
            with path.open("rb") as stream:
                self.db("pg_restore", "-U", "booking", "-d", database, "--single-transaction",
                        "--exit-on-error", "--no-owner", stdin=stream)
            check(self.sql(database, CHECK_SQL) == revision)
            if validate_cms:
                prepared = self.sql(database, """
                    SELECT (SELECT count(*) FROM cms_publication WHERE state = 'prepared')
                         + (SELECT count(*) FROM cms_chooser_publication WHERE state = 'prepared')
                """)
                if prepared != "0":
                    raise BackupDiagnostic("cms-backup: archived database contains an unfinished publication")
            keep = target is not None
        finally:
            if not keep:
                self.db("dropdb", "-U", "booking", "--force", database)

    def create(self, kind):
        self.verify_backup_space()
        self.phase = "dump"
        revision = self.sql("booking", "SELECT version_num FROM alembic_version")
        check(re.fullmatch(r"[a-zA-Z0-9_]{1,64}", revision))
        with tempfile.TemporaryDirectory(dir=self.directory) as tmp:
            raw = Path(tmp) / "pending"
            with raw.open("xb") as stream:
                self.db("pg_dump", "-U", "booking", "-d", "booking", "-Fc", stdout=stream)
            name = f"{self.env}-{kind}-{now().strftime(STAMP)}-{revision}-{digest(raw)}.dump"
            candidate = raw.rename(Path(tmp) / name)
            self.phase = "test-restore"
            self.restore(candidate)
            self.phase = "commit"
            final = self.directory / name
            commit(candidate, final)
        self.phase = "local-retention"
        self.rotate_local(kind, final)
        return final

    def rotate_local(self, kind, current):
        # Take a complete inventory before any unlink. Never count an unreadable
        # or corrupt file towards the number of usable recovery points.
        report = {"checked_at": now().isoformat(), "corrupt": [], "skipped": True}
        self.status.setdefault("retention", {})[kind] = report
        verified = set()

        def snapshot(path):
            info = path.lstat()
            check(stat.S_ISREG(info.st_mode))
            return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns

        try:
            inventory = {}
            paths = sorted(self.directory.iterdir(), key=lambda path: (path != current, path.name))
            for path in paths:
                match = NAME.fullmatch(path.name)
                if not match or match.group(1, 2) != (self.env, kind):
                    continue
                report["checking"] = path.name
                inventory[path] = snapshot(path)
                if digest(path) == match[5]:
                    verified.add(path.name)
                else:
                    report["corrupt"].append(path.name)
            report.pop("checking", None)
            check(current.name in verified)
            remove = obsolete(verified, self.env, kind, self.cfg) - {current.name}
            for path, identity in inventory.items():
                report["checking"] = path.name
                check(snapshot(path) == identity)
            report.pop("checking", None)
        except (OSError, ValueError):
            report["error"] = "inventory-unverified"
            print("Local rotation skipped: archive verification incomplete", file=sys.stderr)
            # Do not publish a success for a lost or corrupted new archive.
            if current.name not in verified or report.get("checking") == current.name:
                raise
            return
        if report["corrupt"]:
            print("Local rotation: damaged archives retained; see backup status", file=sys.stderr)
        for old in remove:
            (self.directory / old).unlink()
        report["skipped"] = False

    def save(self):
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            path = Path(tmp) / "state"
            path.write_text(json.dumps(self.status, indent=2) + "\n")
            commit(path, self.state)

    def notify(self, key):
        record = self.status[key]
        if record.get("alerted"):
            return
        try:
            creds = self.cfg.get("alerts") or self.credentials
            owner = int(creds["OWNER_TELEGRAM_ID"])
            token = creds["BOT_TOKEN"]
            check(owner > 0 and re.fullmatch(r"\d+:[a-zA-Z0-9_-]+", token))
            client = http.client.HTTPSConnection("api.telegram.org", timeout=10)
            try:
                payload = {"chat_id": owner, "text": f"⚠️ RB-05 · {self.env} · {key} · {self.phase}. Проверьте резервные копии."}
                client.request("POST", f"/bot{token}/sendMessage", json.dumps(payload).encode(),
                               {"Content-Type": "application/json"})
                check(json.load(client.getresponse())["ok"])
                record["alerted"] = True
            finally:
                client.close()
        except Exception:
            print("Owner alert unavailable", file=sys.stderr)

    def record(self, key, success, path=None):
        record = self.status.setdefault(key, {})
        record.update(result="ok" if success else "failed", checked_at=now().isoformat())
        if success:
            record.pop("failure_stage", None)
            record.update(last_success=record["checked_at"], alerted=False)
            if path:
                record["archive"] = path.name
        else:
            if self.phase != "backup-failed":
                record["failure_stage"] = self.phase
            self.notify(key)
        self.save()

    def monitor(self):
        ok = True
        import cms_backup

        keys = ["cms_local" if cms_backup.enabled(self.root) else "local"]
        if self.cfg.get("s3", {}).get("enabled") is True:
            keys.append("external")
        for key in keys:
            record = self.status.get(key, {})
            timestamp = record.get("last_success")
            fresh = timestamp and 0 <= (now() - datetime.fromisoformat(timestamp)).total_seconds() <= 26 * 3600
            if key in {"local", "cms_local"} and fresh:
                archive = record.get("archive", "")
                path = self.directory / archive
                pattern = cms_backup.NAME if key == "cms_local" else NAME
                match = pattern.fullmatch(archive)
                try:
                    fresh = match and path.is_file() and not path.is_symlink() and digest(path) == match.groups()[-1]
                except OSError:
                    fresh = False
            if key == "external":
                try:
                    self.check_remote(record)
                except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError):
                    # An earlier failed upload still requires a successful upload.
                    if record.get("result") != "failed":
                        self.phase = "head-object"
                    else:
                        self.phase = "backup-failed"
                    self.record(key, False)
                    ok = False
                    continue
                if fresh and (record.get("failure_stage") == "head-object" or record.get("result") == "disabled"):
                    record.update(result="ok", alerted=False)
                    record.pop("failure_stage")
                record["checked_at"] = now().isoformat()
                self.save()
            if not fresh or record.get("result") != "ok":
                self.phase = "missing-or-stale" if record.get("result") != "failed" else "backup-failed"
                self.record(key, False)
                ok = False
        return ok

    def storage(self):
        s3 = self.cfg["s3"]
        check(s3["enabled"] is True)
        endpoint = urlparse(s3["endpoint"])
        check(endpoint.scheme == "https" and endpoint.hostname and not endpoint.username)
        check(re.fullmatch(r"[A-Za-z0-9_/-]+", s3["prefix"]) and s3["prefix"].strip("/"))
        prefix = s3["prefix"].strip("/") + "/" + self.env + "/"
        bucket = s3["bucket"]
        identity = hashlib.sha256(json.dumps([s3["endpoint"], bucket, prefix]).encode()).hexdigest()
        auth = dict(os.environ, AWS_ACCESS_KEY_ID=s3["access_key"], AWS_SECRET_ACCESS_KEY=s3["secret_key"],
                    AWS_EC2_METADATA_DISABLED="true", AWS_PAGER="")
        check(auth["AWS_ACCESS_KEY_ID"] and auth["AWS_SECRET_ACCESS_KEY"])

        def aws(action, *args):
            return run(["aws", "--endpoint-url", s3["endpoint"], "--region", s3["region"],
                        "--output", "json", "s3api", action, "--bucket", bucket, *args],
                       env=auth, timeout=30 if action == "head-object" else 900)

        return prefix, identity, aws

    @staticmethod
    def head(aws, key):
        data = json.loads(aws("head-object", "--key", key))
        check(type(data["ContentLength"]) is int and data["ContentLength"] > 0)
        fields = ("ContentLength", "ETag", "VersionId", "ChecksumCRC32", "ChecksumCRC32C",
                  "ChecksumCRC64NVME", "ChecksumSHA1", "ChecksumSHA256", "ChecksumType")
        result = {field: data[field] for field in fields if data.get(field) is not None}
        metadata = data.get("Metadata")
        check(isinstance(metadata, dict) and re.fullmatch(r"[a-f0-9]{64}", metadata.get("sha256", "")))
        result["sha256"] = metadata["sha256"]
        return result

    def check_remote(self, record):
        prefix, identity, aws = self.storage()
        obj = record["object"]
        key = prefix + record["archive"] + ".gpg"
        check(obj["storage"] == identity and obj["key"] == key)
        check(isinstance(obj["head"], dict) and {"ContentLength", "sha256"} <= obj["head"].keys())
        actual = self.head(aws, key)
        check(all(field in actual and actual[field] == value for field, value in obj["head"].items()))

    def upload(self, path, *, rotate=True):
        self.phase = "external-configuration"
        prefix, identity, aws = self.storage()
        fingerprint = self.cfg["s3"]["fingerprint"]
        check(re.fullmatch(r"[a-fA-F0-9]{40}", fingerprint))
        check(shutil.disk_usage(self.directory).free > path.stat().st_size * 3 + int(self.cfg.get("min_free_mib", 1024)) * MIB)
        with tempfile.TemporaryDirectory(dir=self.directory) as tmp, tempfile.TemporaryDirectory() as keyring:
            self.phase = "encryption"
            encrypted = Path(tmp) / "archive.gpg"
            downloaded = Path(tmp) / "roundtrip"
            run(["gpg", "--homedir", keyring, "--batch", "--import", str(self.root / "backup-public.asc")])
            run(["gpg", "--homedir", keyring, "--batch", "--trust-model", "always", "--recipient", fingerprint,
                 "--output", str(encrypted), "--encrypt", str(path)])
            key = prefix + path.name + ".gpg"
            self.phase = "upload"
            checksum = digest(encrypted)
            aws("put-object", "--key", key, "--body", str(encrypted), "--metadata", "sha256=" + checksum)
            self.phase = "readback"
            response = json.loads(aws("get-object", "--key", key, str(downloaded)))
            check(checksum == digest(downloaded))
            metadata = self.head(aws, key)
            check(metadata["ContentLength"] == encrypted.stat().st_size and metadata["sha256"] == checksum)
            for field in ("ETag", "VersionId"):
                if field in response:
                    check(metadata.get(field) == response[field])
        self.phase = "external-retention"
        listing = json.loads(aws("list-objects-v2", "--prefix", prefix))
        names = {obj["Key"][len(prefix):-4] for obj in listing.get("Contents", [])
                 if obj["Key"].startswith(prefix) and obj["Key"].endswith(".gpg")}
        check(path.name in names)
        # Only rotate objects for which THIS installation verified a complete round trip.
        # An interrupted upload must never displace a known good weekly/monthly copy.
        ledger = self.status.setdefault("verified_uploads", {})
        verified = (set(ledger.get(identity, [])) & names) | {path.name}
        for old in obsolete(verified, self.env, "daily", self.cfg) if rotate else ():
            if old != path.name:
                aws("delete-object", "--key", prefix + old + ".gpg")
                verified.remove(old)
        ledger[identity] = sorted(verified)
        return {"storage": identity, "key": key, "head": metadata}

    def backup(self, before):
        import cms_backup

        full = cms_backup.enabled(self.root)
        key = ("cms_before" if before else "cms_local") if full else ("before" if before else "local")
        try:
            self.inspect()
            self.phase = "postgres"
            kind = "before" if before else "daily"
            if full:
                self.phase = "cms-backup"
                path = cms_backup.create(self, kind, digest, commit, run, now().strftime(STAMP))
            else:
                path = self.create(kind)
        except Exception:
            try:
                self.record(key, False)
            except Exception:
                print("Backup failure status could not be saved.", file=sys.stderr)
            raise
        self.record(key, True, path)
        print(path)
        if before:
            return
        if self.cfg.get("s3", {}).get("enabled") is not True:
            self.status.setdefault("external", {})["result"] = "disabled"
            self.save()
            return
        try:
            obj = self.upload(path, rotate=False) if full else self.upload(path)
        except Exception:
            self.record("external", False)
            raise
        self.status.setdefault("external", {})["object"] = obj
        self.record("external", True, path)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["daily", "before", "preflight", "restore", "verify", "monitor", "status", "verify-cms", "extract-cms"])
    parser.add_argument("archive", nargs="?", type=Path)
    parser.add_argument("target", nargs="?")
    parser.add_argument("--legacy-revision")
    args = parser.parse_args()
    installed = next((p for p in Path(__file__).resolve().parents if p.name in PROJECTS), None)
    root = Path(os.environ.get("REST_BOT_HOME", installed or Path.home() / "rest-bot"))
    check(installed is None or root.resolve() == installed)
    lock = root / "deploy.lock"
    with lock.open("a") as handle:
        fd = handle.fileno()
        if args.action in ("before", "preflight"):
            check(os.path.samestat(os.fstat(9), os.stat(lock)))
            fd = 9  # inherited open file description, already held by release.sh
        fcntl.flock(fd, fcntl.LOCK_EX)
        job = Backup(root)
        try:
            execute(job, args)
        except BackupDiagnostic:
            raise
        except subprocess.TimeoutExpired:
            raise BackupDiagnostic(f"{job.phase}: required command timed out") from None
        except subprocess.CalledProcessError:
            raise BackupDiagnostic(f"{job.phase}: required command failed") from None
        except OSError:
            raise BackupDiagnostic(f"{job.phase}: filesystem or runtime access failed") from None
        except (ValueError, KeyError, TypeError, IndexError):
            raise BackupDiagnostic(f"{job.phase}: configuration or backup data failed validation") from None


def execute(job, args):
    if args.action == "preflight":
        job.inspect()
        job.verify_backup_space()
        import cms_backup

        if cms_backup.enabled(job.root):
            job.space(3 * (cms_backup.estimate(job.root / "public-sites/content")
                           + int(job.sql("booking", "SELECT pg_database_size(current_database())"))))
    elif args.action in ("verify-cms", "extract-cms"):
        import cms_backup

        job.inspect()
        check(args.archive and (args.action == "verify-cms" or args.target))
        cms_backup.verify(job, args.archive, digest, Path(args.target) if args.action == "extract-cms" else None)
        print("CMS archive and isolated database restore validated")
    elif args.action == "status":
        print(json.dumps(job.status, indent=2))
    elif args.action == "monitor":
        try:
            job.inspect()
        except Exception:
            pass
        check(job.monitor())
    elif args.action in ("restore", "verify"):
        job.inspect()
        check(args.archive and (args.action == "verify" or args.target))
        job.space(args.archive.stat().st_size * 3)
        job.restore(args.archive, args.target if args.action == "restore" else None, args.legacy_revision)
        print("Restore validated")
    else:
        job.backup(args.action == "before")


if __name__ == "__main__":
    try:
        main()
    except BackupDiagnostic as error:
        sys.exit(f"Backup operation failed: {error}.")
    except Exception:
        sys.exit("Backup operation failed: setup or runtime error; check backup configuration and infrastructure.")
