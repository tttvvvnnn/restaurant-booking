import importlib.util
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("component_plan", Path(__file__).parents[2] / "deploy/component-plan.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
HEAD, HEALTHY = "1" * 40, "2" * 40


class ComponentPlanTest(unittest.TestCase):
    def test_components(self):
        for path, groups in {
            "docs/ARCHITECTURE.md": {"documentation"},
            "frontend/src/App.tsx": {"frontend"},
            "backend/app/main.py": {"backend", "telegram", "api-contract"},
            "websites/beer-bar/src/pages/index.astro": {"beer-bar"},
            "websites/shared/guest/storage.mjs": module.SITES | {"shared-sites", "preview", "publisher"},
            "websites/Dockerfile.preview": {"preview"},
            "websites/tools/publisher.mjs": {"publisher"},
            "backend/openapi.json": {"api-contract", "backend", "frontend"},
            "backend/migrations/env.py": {"migrations", "backend", "telegram", "api-contract"},
            "compose.yml": module.ALL,
        }.items():
            with self.subTest(path=path):
                self.assertEqual(module.classify(path), groups)

    def test_staging_uses_healthy_base_and_reuses_unchanged_digests(self):
        images = {name: f"ghcr.io/example/{name}@sha256:" + "4" * 64 for name in module.IMAGES}
        state = {"environment": "staging", "status": "healthy", "sha": HEALTHY, "images": images}
        with patch.object(module, "git", side_effect=[b"", b"frontend/old.ts\0websites/chooser/new.astro\0"]) as git:
            result = module.plan(HEAD, state=state, staging=True)
        self.assertEqual(result["build"], ["public-chooser", "web"])
        self.assertEqual(result["reuse"]["api"], images["api"])
        self.assertEqual(git.call_args.args[4:6], (HEALTHY, HEAD))

        with patch.object(module, "git", side_effect=[b"", b""]):
            result = module.plan(HEALTHY, state=state, staging=True)
        self.assertEqual(result["build"], [])
        self.assertEqual(result["reuse"], images)

        with patch.object(module, "git", side_effect=subprocess.CalledProcessError(1, "git")):
            self.assertIn("blocked", module.plan(HEAD, state=state, staging=True))
        for unavailable in (None, state | {"status": "failed"}, state | {"environment": "production"}):
            self.assertEqual(module.plan(HEAD, state=unavailable, staging=True)["build"], sorted(images))

    def test_docs_and_migrations(self):
        with patch.object(module, "git", return_value=b"docs/test.md\0"):
            self.assertEqual(module.plan(HEAD, base=HEALTHY)["build"], [])
        with patch.object(module, "git", return_value=b"backend/migrations/revision.py\0"):
            result = module.plan(HEAD, base=HEALTHY)
        self.assertEqual(result["build"], ["api"])
        self.assertTrue(result["manual_rollback_review"])


if __name__ == "__main__":
    unittest.main()

