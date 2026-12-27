"""Synthetic fixtures only. Real GPG, no network or access to a deployment."""
import io
import json
import subprocess
import sys
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deploy"))
import backup as b


def filename(date, env="staging", kind="daily"):
    return f"{env}-{kind}-{date.strftime(b.STAMP)}-test-{'0'*64}.dump"


class BackupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "rest-bot-staging"
        self.root.mkdir()
        self.job = b.Backup(self.root)
        self.path = self.sample(b.now())

    def sample(self, date, kind="daily"):
        content = b"synthetic archive"
        name = filename(date, kind=kind).replace("0" * 64, b.hashlib.sha256(content).hexdigest())
        path = self.job.directory / name
        path.write_bytes(content)
        return path

    def damaged_period(self, age, interval, kind="daily"):
        self.path.unlink()
        start = b.datetime(2026, 12, 31, 3, tzinfo=b.timezone.utc)
        current = self.sample(start, kind)
        bad = self.sample(start - age, kind)
        fallback = self.sample(start - age - interval, kind)
        redundant = self.sample(start - age - interval * 2, kind)
        bad.write_bytes(b"corrupted")
        self.job.rotate_local(kind, current)
        self.job.save()
        report = b.Backup(self.root).status["retention"][kind]
        self.assertEqual(report["corrupt"], [bad.name])
        self.assertFalse(report["skipped"])
        self.assertTrue(current.exists() and fallback.exists() and bad.exists())
        self.assertFalse(redundant.exists())

    def test_cms_restore_rejects_pending_publications_and_drops_temp_db(self):
        dump = self.root / "database.dump"
        dump.write_bytes(b"synthetic")
        with patch.object(self.job, "db") as db, patch.object(
            self.job, "sql", side_effect=["revision", "1"],
        ):
            with self.assertRaisesRegex(b.BackupDiagnostic, "unfinished publication"):
                self.job.restore(dump, legacy_revision="revision", validate_cms=True)
        self.assertEqual(db.call_args.args[0], "dropdb")

    def test_corrupt_latest_in_day(self):
        self.damaged_period(timedelta(days=1), timedelta(minutes=5))

    def test_corrupt_weekly(self):
        # Sunday and previous days of the same ISO week, outside daily retention.
        self.job.cfg.update(daily=1, monthly=1)
        self.damaged_period(timedelta(days=11), timedelta(days=1))

    def test_corrupt_monthly(self):
        self.job.cfg.update(daily=1, weekly=1)
        self.damaged_period(timedelta(days=31), timedelta(days=1))

    def test_corrupt_before_release(self):
        self.job.cfg["before"] = 2
        self.damaged_period(timedelta(hours=1), timedelta(hours=1), "before")

    def test_unavailable_file_blocks_entire_rotation(self):
        self.job.cfg.update(daily=1, weekly=1, monthly=1)
        old = self.sample(b.now() - timedelta(days=10))
        unknown = self.sample(b.now() - timedelta(days=3))
        original = b.digest
        def unreadable(path):
            if path == unknown:
                raise PermissionError
            return original(path)
        with patch.object(b, "digest", side_effect=unreadable):
            self.job.rotate_local("daily", self.path)
        self.assertTrue(old.exists() and unknown.exists() and self.path.exists())
        self.assertTrue(self.job.status["retention"]["daily"]["skipped"])
        self.assertEqual(self.job.status["retention"]["daily"]["checking"], unknown.name)

    def test_replacement_during_rotation_preserves_all_files(self):
        old = self.sample(b.now() - timedelta(days=100))
        self.job.cfg.update(daily=1, weekly=1, monthly=1)
        original = b.digest

        def replace(path):
            result = original(path)
            if path == old:
                old.write_bytes(b"changed while reading")
            return result

        with patch.object(b, "digest", side_effect=replace):
            self.job.rotate_local("daily", self.path)
        self.assertTrue(old.exists() and self.path.exists())
        self.assertTrue(self.job.status["retention"]["daily"]["skipped"])

    def test_default_counts_ignore_damaged_slots(self):
        for kind, count in (("daily", 7), ("before", 5)):
            self.path.unlink(missing_ok=True)
            base = b.datetime(2026, 12, 31, 3, tzinfo=b.timezone.utc)
            files = [self.sample(base - timedelta(days=i), kind) for i in range(count + 1)]
            files[1].write_bytes(b"broken")
            self.job.rotate_local(kind, files[0])
            self.assertTrue(all(path.exists() for path in files))

    def external_fixture(self):
        self.job.cfg["s3"] = {"enabled": True, "endpoint": "https://synthetic.invalid", "region": "test",
                              "prefix": "test", "bucket": "test", "access_key": "id", "secret_key": "secret"}
        prefix, identity, _ = self.job.storage()
        self.head = {"ContentLength": 120, "ETag": "abc", "VersionId": "v1", "ChecksumSHA256": "abc",
                     "Metadata": {"sha256": "a" * 64}}
        meta = b.Backup.head(lambda *args: json.dumps(self.head), "test")
        self.job.record("local", True, self.path)
        self.job.status["external"] = {"object": {"storage": identity, "key": prefix + self.path.name + ".gpg",
                                                  "head": meta}}
        self.job.record("external", True, self.path)
        return self.job.status["external"]

    def test_head_only_no_download_or_timestamp_refresh(self):
        record = self.external_fixture()
        stamp = record["last_success"]
        with patch.object(b, "run", return_value=json.dumps(self.head)) as call:
            self.assertTrue(self.job.monitor())
            call.assert_called_once()
            self.assertIn("head-object", call.call_args.args[0])
            self.assertIn(record["object"]["key"], call.call_args.args[0])
        self.assertEqual(record["last_success"], stamp)

    def test_deleted_object(self):
        record = self.external_fixture()
        with patch.object(b, "run", side_effect=subprocess.CalledProcessError(254, ["aws"])):
            self.assertFalse(self.job.monitor())
        self.assertEqual(record["failure_stage"], "head-object")
        self.assertEqual(self.job.status["local"]["result"], "ok")

    def test_changed_metadata(self):
        for field in ("ContentLength", "ETag", "VersionId", "ChecksumSHA256", "Metadata"):
            with self.subTest(field=field):
                record = self.external_fixture()
                altered = dict(self.head)
                altered[field] = {"sha256": "changed"} if field == "Metadata" else 121
                with patch.object(b, "run", return_value=json.dumps(altered)):
                    self.assertFalse(self.job.monitor())
                self.assertEqual(record["result"], "failed")

    def test_disabled_no_storage_calls(self):
        self.external_fixture()
        self.job.cfg["s3"]["enabled"] = False
        with patch.object(b, "run") as call, patch.object(b.http.client, "HTTPSConnection") as telegram:
            self.assertTrue(self.job.monitor())
            call.assert_not_called()
            telegram.assert_not_called()

    def test_outage_restart_recovery_and_next_failure(self):
        record = self.external_fixture()
        timestamp = record["last_success"]
        creds = {"OWNER_TELEGRAM_ID": "77", "BOT_TOKEN": "11:synthetic"}
        self.job.credentials = creds
        with (patch.object(b.http.client, "HTTPSConnection") as https,
              patch.object(b, "run", side_effect=[TimeoutError, TimeoutError, json.dumps(self.head), TimeoutError])):
            client = https.return_value
            client.getresponse.side_effect = lambda: io.BytesIO(b'{"ok":true}')
            self.assertFalse(self.job.monitor())
            restarted = b.Backup(self.root)
            restarted.credentials = creds
            restarted.cfg = self.job.cfg
            self.assertFalse(restarted.monitor())
            self.assertEqual(client.request.call_count, 1)
            self.assertTrue(restarted.monitor())
            self.assertEqual(restarted.status["external"]["last_success"], timestamp)
            self.assertEqual(restarted.status["external"]["result"], "ok")
            self.assertFalse(restarted.monitor())
            self.assertEqual(client.request.call_count, 2)

    def test_head_cannot_mask_failed_upload_or_stale_copy(self):
        record = self.external_fixture()
        with patch.object(b, "run", return_value=json.dumps(self.head)):
            self.job.phase = "upload"
            self.job.record("external", False)
            self.assertFalse(self.job.monitor())
            self.assertEqual(record["failure_stage"], "upload")
            self.job.record("external", True, self.path)
            record["last_success"] = (b.now() - timedelta(hours=27)).isoformat()
            self.assertFalse(self.job.monitor())

    def test_calendar_retention_and_namespaces(self):
        first = b.datetime(2026, 12, 31, 3, tzinfo=b.timezone.utc)
        daily = [filename(first - timedelta(days=i)) for i in range(120)]
        foreign = [filename(first, "production"), "notes", filename(first, kind="before")]
        deleted = b.obsolete(daily + foreign, "staging", "daily", {})
        self.assertEqual(set(daily + foreign) - deleted,
                         {daily[i] for i in [0, 1, 2, 3, 4, 5, 6, 11, 18, 31, 61]} | set(foreign))
        before = [filename(first - timedelta(hours=i), kind="before") for i in range(9)]
        self.assertEqual(b.obsolete(before + daily, "staging", "before", {}), set(before[5:]))
        self.assertEqual(b.obsolete(before, "staging", "before", {"before": 1}), set(before[1:]))
        with self.assertRaises(ValueError):
            b.obsolete(daily, "staging", "daily", {"daily": 0})

    def test_moscow_midnight_and_repeated_manual_run(self):
        start = b.datetime(2026, 1, 1, 21, tzinfo=b.timezone.utc)
        names = [filename(start + timedelta(minutes=i)) for i in [-1, 0, 1]]
        self.assertEqual(b.obsolete(names, "staging", "daily", {}), {names[1]})

    def test_no_rotation_when_disk_or_postgres_fails(self):
        for error in (ValueError(), subprocess.CalledProcessError(1, ["pg_dump"])):
            with (patch.object(self.job, "inspect"), patch.object(self.job, "sql", side_effect=["123", "test"]),
                  patch.object(self.job, "db", side_effect=error),
                  patch.object(b.shutil, "disk_usage") as usage, patch.object(b, "obsolete") as rotate):
                usage.return_value.free = 0 if isinstance(error, ValueError) else 10**12
                if isinstance(error, ValueError):
                    failure = self.assertRaisesRegex(
                        b.BackupDiagnostic, "backup volume available 0 bytes; required 1073742193 bytes",
                    )
                else:
                    failure = self.assertRaises(subprocess.CalledProcessError)
                with failure:
                    self.job.backup(False)
                rotate.assert_not_called()
                self.assertEqual(list(self.job.directory.iterdir()), [self.path])
                self.assertEqual(self.job.status["local"]["result"], "failed")

    def test_restore_failure_preserves_previous_copy(self):
        with (patch.object(self.job, "sql", side_effect=["123", "test"]), patch.object(self.job, "space"),
              patch.object(self.job, "db"), patch.object(self.job, "restore", side_effect=ValueError),
              self.assertRaises(ValueError)):
            self.job.create("daily")
        self.assertEqual(list(self.job.directory.iterdir()), [self.path])

    def test_disabled_then_unavailable_external(self):
        with (patch.object(self.job, "inspect"), patch.object(self.job, "create", return_value=self.path),
              patch.object(self.job, "upload", side_effect=TimeoutError) as upload):
            self.job.backup(False)
            upload.assert_not_called()
            self.assertEqual(self.job.status["external"]["result"], "disabled")
            self.job.cfg["s3"] = {"enabled": True}
            with self.assertRaises(TimeoutError):
                self.job.backup(False)
            self.assertEqual(self.job.status["external"]["result"], "failed")
            self.assertEqual(self.job.status["local"]["result"], "ok")
            self.assertTrue(self.path.exists())

    def test_environment_mismatch(self):
        with patch.object(b, "run", return_value=b'{"name":"restaurant-booking"}'), self.assertRaises(ValueError):
            self.job.inspect()
        with self.assertRaises(ValueError):
            self.job.restore(Path(filename(b.now(), "production")))

    def test_owner_only_staleness_deduplication_across_restart(self):
        creds = {"OWNER_TELEGRAM_ID": "77", "BOT_TOKEN": "11:synthetic"}
        with patch.object(b.http.client, "HTTPSConnection") as https:
            client = https.return_value
            client.getresponse.side_effect = lambda: io.BytesIO(b'{"ok":true}')
            self.job.credentials = creds
            self.job.record("local", True, self.path)
            self.job.status["local"]["last_success"] = (b.now() - timedelta(hours=27)).isoformat()
            self.assertFalse(self.job.monitor())
            restarted = b.Backup(self.root)
            restarted.credentials = creds
            self.assertFalse(restarted.monitor())
            self.assertEqual(client.request.call_count, 1)
            payload = json.loads(client.request.call_args.args[2])
            self.assertEqual(payload["chat_id"], 77)
            self.assertNotIn("synthetic", payload["text"])
            restarted.record("local", True, self.path)
            restarted.record("local", False)
            self.assertEqual(client.request.call_count, 2)
            creds["OWNER_TELEGRAM_ID"] = "-77"
            restarted.record("external", False)
            self.assertEqual(client.request.call_count, 2)

    def test_real_encryption_readback_and_safe_remote_rotation(self):
        keys = self.root.parent / "keys"
        keys.mkdir(mode=0o700)
        gpg = ["gpg", "--homedir", str(keys), "--batch", "--pinentry-mode", "loopback", "--passphrase", ""]
        self.addCleanup(subprocess.run, ["gpgconf", "--homedir", str(keys), "--kill", "gpg-agent"])
        b.run(gpg + ["--quick-generate-key", "RB05 synthetic", "rsa2048", "encr", "1d"])
        fingerprint = b.run(gpg + ["--with-colons", "--list-keys"]).decode().split("fpr:::::::::")[1].split(":")[0]
        (self.root / "backup-public.asc").write_bytes(b.run(gpg + ["--armor", "--export", fingerprint]))
        self.job.cfg.update(s3={"endpoint": "https://synthetic.invalid", "region": "test", "bucket": "test",
                                "prefix": "rb05", "access_key": "test", "secret_key": "secret",
                                "fingerprint": fingerprint, "enabled": True})
        objects = {"rb05/production/other.gpg": b"untouched"}
        calls = []
        real_run = b.run
        corrupt = False

        def fake(cmd, **kwargs):
            if cmd[0] != "aws":
                return real_run(cmd, **kwargs)
            self.assertNotIn("secret", cmd)
            action = cmd[cmd.index("s3api") + 1]
            calls.append(action)
            if action == "list-objects-v2":
                return json.dumps({"Contents": [{"Key": key} for key in objects]})
            key = cmd[cmd.index("--key") + 1]
            self.assertTrue(key.startswith("rb05/staging/"))
            if action == "put-object":
                objects[key] = Path(cmd[cmd.index("--body") + 1]).read_bytes()
                self.assertIn("sha256=" + b.hashlib.sha256(objects[key]).hexdigest(), cmd)
            elif action == "head-object":
                return json.dumps({"ContentLength": len(objects[key]), "ETag": "test",
                                   "Metadata": {"sha256": b.hashlib.sha256(objects[key]).hexdigest()}})
            elif action == "get-object":
                Path(cmd[-1]).write_bytes(b"bad" if corrupt else objects[key])
                return json.dumps({"ETag": "test"})
            elif action == "delete-object":
                del objects[key]
            else:
                self.fail(action)

        with patch.object(b, "run", side_effect=fake):
            with patch.object(self.job, "inspect"), patch.object(self.job, "create", return_value=self.path):
                self.job.backup(False)
            saved = b.Backup(self.root).status["external"]["object"]
            self.assertEqual(saved["key"], "rb05/staging/" + self.path.name + ".gpg")
            self.assertEqual(saved["head"]["ContentLength"], len(objects[saved["key"]]))
            self.assertEqual(saved["head"]["ETag"], "test")
            self.assertTrue(self.job.monitor())
            self.assertEqual(calls[-1], "head-object")
            ciphertext = objects["rb05/staging/" + self.path.name + ".gpg"]
            self.assertNotIn(b"synthetic archive", ciphertext)
            self.assertEqual(real_run(gpg + ["--decrypt"], input=ciphertext), self.path.read_bytes())
            another = self.path.with_name(filename(b.now() + timedelta(seconds=1)))
            another.write_bytes(b"next")
            corrupt = True
            with self.assertRaises(ValueError):
                self.job.upload(another)
            self.assertNotIn("delete-object", calls)
            corrupt = False
            self.job.upload(another)
            self.assertEqual(calls.count("delete-object"), 1)
            self.assertEqual(objects["rb05/production/other.gpg"], b"untouched")


if __name__ == "__main__":
    unittest.main()
