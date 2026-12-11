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
        self.path = self.job.directory / filename(b.now())
        self.path.write_bytes(b"synthetic archive")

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
                with self.assertRaises(type(error)):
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
            elif action == "get-object":
                Path(cmd[-1]).write_bytes(b"bad" if corrupt else objects[key])
            elif action == "delete-object":
                del objects[key]
            else:
                self.fail(action)

        with patch.object(b, "run", side_effect=fake):
            self.job.upload(self.path)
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
