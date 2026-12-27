import hashlib
import io
import signal
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deploy"))
import cms_backup


def checksum(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class BackupTest(unittest.TestCase):
    def test_round_trip_all_stores_and_manifest(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            content = root / "stores"
            for site in cms_backup.STORES:
                path = content / site
                path.mkdir(parents=True)
                (path / "published.json").write_text(site)
                (path / "media").mkdir()
            dump = root / "source.dump"
            dump.write_bytes(b"synthetic database")
            checksums = {"database.dump": checksum(dump)}
            checksums.update({f"content/{site}/published.json": checksum(content / site / "published.json")
                              for site in cms_backup.STORES})
            archive = root / "test.tar"
            destination = root / "restore"
            destination.mkdir()
            cms_backup.pack(archive, dump, content, checksums, "revision", cms_backup.tree(content))
            self.assertEqual(cms_backup.extract(archive, destination, checksum), "revision")
            self.assertEqual(cms_backup.tree(content), cms_backup.tree(destination / "content"))
            self.assertEqual(checksum(destination / "database.dump"), checksum(dump))
            expected_hash = checksum(archive)
            verified = archive.rename(root / f"staging-cms-daily-20261226T120000000000Z-{expected_hash}.tar")
            restored = []
            job = SimpleNamespace(env="staging", directory=root, space=lambda size: None,
                                  restore=lambda path, legacy_revision, validate_cms: restored.append((checksum(path), legacy_revision, validate_cms)))
            cms_backup.verify(job, verified, checksum)
            self.assertEqual(restored, [(checksum(dump), "revision", True)])
            (content / "chooser/published.json").write_text("different bytes")
            corrupt = root / "corrupt.tar"
            cms_backup.pack(corrupt, dump, content, checksums, "revision", cms_backup.tree(content))
            with self.assertRaisesRegex(ValueError, "checksum"):
                cms_backup.extract(corrupt, destination, checksum)

    def test_archive_rejects_traversal_and_links(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            for name in ("content/bar/../../outside", "content/bar/link"):
                with self.subTest(name=name):
                    archive = root / "invalid.tar"
                    with tarfile.open(archive, "w:") as output:
                        info = tarfile.TarInfo(name)
                        info.type = tarfile.SYMTYPE
                        info.linkname = "/outside"
                        output.addfile(info, io.BytesIO())
                    with self.assertRaisesRegex(ValueError, "Unsafe"):
                        cms_backup.extract(archive, root, checksum)

    def test_daily_quiesces_only_publisher_and_recovers_on_failure(self):
        commands = []
        active = True
        container = "a" * 12

        def run(args, timeout):
            nonlocal active
            commands.append(args)
            if args[1] == "ps":
                return container.encode() if active else b""
            if args[1] == "stop":
                active = False
            if args[1] == "start":
                active = True
            return b""

        with self.assertRaisesRegex(InterruptedError, "CMS backup interrupted"):
            with cms_backup.quiet_publisher(SimpleNamespace(project="test"), "daily", run):
                self.assertFalse(active)
                signal.raise_signal(signal.SIGTERM)
        self.assertTrue(active)
        self.assertEqual([cmd[-1] for cmd in commands if cmd[1] in {"start", "stop"}],
                         [container, container])

    def test_requires_all_stores_and_no_inflight_lock(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / "bar").mkdir()
            with self.assertRaisesRegex(ValueError, "Missing"):
                cms_backup.tree(root)
            for name in ("italia", "chooser"):
                (root / name).mkdir()
            (root / "chooser/.publishing").mkdir()
            with self.assertRaisesRegex(ValueError, "holds its store lock"):
                cms_backup.tree(root)


if __name__ == "__main__":
    unittest.main()

