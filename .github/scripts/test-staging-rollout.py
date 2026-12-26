import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("staging_rollout", Path(__file__).parents[2] / "deploy/staging_rollout.py")
rollout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rollout)


def manifest(char):
    return {
        "environment": "staging", "sha": char * 40, "release_id": char,
        "configuration": "same-runtime-settings", "schema": ["original"],
        "enabled": ["api", "web", "bot", "notifications", "cms-preview", "cms-publisher"],
        "images": {name: f"ghcr.io/example/{name}@sha256:" + "1" * 64 for name in rollout.IMAGES},
        "versions": dict.fromkeys(rollout.IMAGES, "1"),
    }


class Runtime:
    def __init__(self):
        self.events = []
        self.revisions = ["original"]
        self.fail = None
        self.interrupt = False
        self.ancestor = True
        self.publisher = True
        self.sites = {name: image for name, image in manifest("1")["images"].items() if name in rollout.PUBLIC}

    def publisher_running(self):
        return self.publisher

    def public_digests(self):
        if self.sites is None:
            raise OSError("public-site state unavailable")
        return self.sites

    def verify_candidate(self, candidate):
        self.events.append(("verify", candidate["sha"]))

    def is_ancestor(self, base, candidate):
        return self.ancestor

    def schema(self):
        return self.revisions

    def backup(self):
        self.events.append("backup")

    def stop(self, services):
        self.events.append(("stop", services))
        if "cms-publisher" in services:
            self.publisher = False

    def migrate(self, manifest):
        self.events.append("migrate")
        self.revisions = manifest["schema"]

    def replace(self, manifest, services):
        self.events.append(("replace", manifest["release_id"], services))
        if self.interrupt:
            raise KeyboardInterrupt

    def healthy(self, manifest, services):
        self.events.append(("check", manifest["release_id"], services))
        if self.fail == manifest["release_id"]:
            raise RuntimeError("healthcheck failed")


class RolloutTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.current = self.directory / "current.json"
        self.journal = self.directory / "pending.json"
        self.runtime = Runtime()
        self.baseline = manifest("1") | {"status": "healthy"}
        rollout.atomic_write(self.current, self.baseline)
        self.candidate = manifest("2")

    def change(self, image):
        self.candidate["images"][image] = f"ghcr.io/example/{image}@sha256:" + "2" * 64
        self.candidate["versions"][image] = "2"

    def run_rollout(self, migrations=False):
        return rollout.rollout(
            self.runtime, self.directory, self.directory / "deploy.lock", self.candidate,
            migrations_changed=migrations,
        )

    def replacements(self):
        return [event[1:] for event in self.runtime.events if isinstance(event, tuple) and event[0] == "replace"]

    def test_web_only_and_repeat(self):
        self.change("web")
        self.assertEqual(self.run_rollout(), "partial")
        self.assertEqual(self.replacements(), [("2", ("web",))])
        self.assertIn("db", self.runtime.events[-2][2])
        self.assertEqual(rollout.load(self.directory / "previous.json"), self.baseline)
        self.assertEqual(rollout.load(self.current)["status"], "healthy")
        self.assertIn("deployed_at", rollout.load(self.current))
        self.assertEqual(self.run_rollout(), "unchanged")
        self.assertEqual(len(self.replacements()), 1)
        self.assertFalse(self.journal.exists())

    def test_api_only(self):
        self.change("api")
        self.assertEqual(self.run_rollout(), "partial")
        self.assertEqual(self.replacements(), [("2", ("api", "bot", "notifications"))])
        self.assertNotIn("migrate", self.runtime.events)

    def test_public_only_is_checked_by_existing_site_pipeline(self):
        self.change("public-beer-bar")
        self.runtime.sites["public-beer-bar"] = self.candidate["images"]["public-beer-bar"]
        self.assertEqual(self.run_rollout(), "partial")
        self.assertEqual(self.replacements(), [])
        self.assertIn("public-beer-bar", self.runtime.events[-2][2])

    def test_migrations_require_backup_and_block_rollback(self):
        self.change("api")
        self.candidate["schema"] = ["next"]
        self.runtime.fail = "2"
        with self.assertRaisesRegex(rollout.Blocked, "automatic rollback is blocked"):
            self.run_rollout(migrations=True)
        self.assertIn(("stop", ("bot", "notifications", "cms-publisher")), self.runtime.events)
        self.assertLess(self.runtime.events.index("backup"), self.runtime.events.index("migrate"))
        self.assertEqual([entry[0] for entry in self.replacements()], ["2"])
        self.assertEqual(rollout.load(self.current), self.baseline)
        self.assertEqual(rollout.load(self.journal)["phase"], "migrating")

    def test_healthcheck_failure_restores_only_changed_service(self):
        self.change("web")
        self.runtime.fail = "2"
        with self.assertRaisesRegex(RuntimeError, "healthcheck failed"):
            self.run_rollout()
        self.assertEqual(self.replacements(), [("2", ("web",)), ("1", ("web",))])
        self.assertEqual(rollout.load(self.current), self.baseline)
        self.assertFalse(self.journal.exists())

    def test_interruption_restores_previous_before_retry(self):
        self.change("web")
        self.runtime.interrupt = True
        with self.assertRaises(KeyboardInterrupt):
            self.run_rollout()
        self.assertEqual(rollout.load(self.current), self.baseline)
        self.assertTrue(self.journal.exists())
        self.runtime.interrupt = False
        self.assertEqual(self.run_rollout(), "partial")
        self.assertEqual(self.replacements(), [("2", ("web",)), ("1", ("web",)), ("2", ("web",))])

    def test_migration_quiesces_unchanged_publisher_without_enabling_disabled_one(self):
        self.change("api")
        self.candidate["schema"] = ["next"]
        self.baseline["enabled"].remove("cms-publisher")
        self.candidate["enabled"].remove("cms-publisher")
        rollout.atomic_write(self.current, self.baseline)
        self.assertEqual(self.run_rollout(migrations=True), "full")
        stop = ("stop", ("bot", "notifications", "cms-publisher"))
        self.assertLess(self.runtime.events.index(stop), self.runtime.events.index("backup"))
        self.assertLess(self.runtime.events.index("backup"), self.runtime.events.index("migrate"))
        self.assertNotIn("cms-publisher", self.replacements()[0][1])

    def test_public_state_must_be_attested_before_commit(self):
        self.change("public-beer-bar")
        for sites in (self.runtime.sites, None):
            with self.subTest(sites=sites):
                self.runtime.sites = sites
                with self.assertRaisesRegex(rollout.Blocked, "Independent public-site state"):
                    self.run_rollout()
                self.assertEqual(rollout.load(self.current), self.baseline)
                self.assertEqual(self.replacements(), [])

    def test_recovery_keeps_journal_when_public_health_fails(self):
        self.change("web")
        self.runtime.interrupt = True
        with self.assertRaises(KeyboardInterrupt):
            self.run_rollout()
        self.runtime.interrupt = False
        self.runtime.sites = None
        with self.assertRaisesRegex(rollout.Blocked, "Independent public-site state"):
            self.run_rollout()
        self.assertEqual(self.replacements(), [("2", ("web",)), ("1", ("web",))])
        self.assertEqual(rollout.load(self.current), self.baseline)
        self.assertTrue(self.journal.exists())

    def test_stale_candidate_cannot_mutate_runtime(self):
        self.change("web")
        self.runtime.ancestor = False
        with self.assertRaisesRegex(rollout.Blocked, "older"):
            self.run_rollout()
        self.assertEqual(self.replacements(), [])
        self.assertFalse(self.journal.exists())


if __name__ == "__main__":
    unittest.main()

