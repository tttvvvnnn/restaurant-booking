import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("promotion", Path(__file__).with_name("release-promotion.py"))
promotion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(promotion)

SHA = "a" * 40
REPO = "example/reservations"
API = f"ghcr.io/{REPO}/api@sha256:" + "1" * 64
WEB = f"ghcr.io/{REPO}/web@sha256:" + "2" * 64
IMAGES = f"API_IMAGE={API}\nWEB_IMAGE={WEB}\n"
TAG = "v0.2.1"
RUN = {"head_branch": "main", "head_sha": SHA, "path": ".github/workflows/ci.yml",
       "status": "completed", "conclusion": "success", "event": "push", "id": 41, "run_attempt": 1}
RELEASE = {"tag_name": TAG, "draft": False, "prerelease": False, "published_at": "synthetic-date"}
ART = {"name": promotion.ARTIFACT, "id": 78, "expired": False}
JOB = {"name": "staging", "conclusion": "success", "run_attempt": 1}
META = {"run_id": 41, "attempt": 1, "sha": SHA, "tag": TAG, "api": API, "web": WEB}


def bundle(meta, image_env=IMAGES):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        entries = {"compose.yml": "synthetic compose", "images.env": image_env}
        if meta is not None:
            entries["promotion.json"] = json.dumps(meta)
        for name, value in entries.items():
            member = tarfile.TarInfo(name)
            data = value.encode()
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    buffer.seek(0)
    return tarfile.open(fileobj=buffer)


class PromotionTest(unittest.TestCase):
    def test_pr_and_ordinary_main_never_resolve_as_production(self):
        for event in ("pull_request", "push"):
            self.assertEqual(promotion.resolve(SHA, 1, event, "", "", "", "v0.2.0", ""),
                             ("0.2.0+sha.aaaaaaa", "", "false"))
        self.assertEqual(promotion.resolve(SHA, 1, "push", "false", "", "", TAG, TAG)[-1], "false")

    def test_created_release_and_recovery_require_published_exact_tag(self):
        with (
            patch.object(promotion, "api", return_value=RELEASE),
            patch.object(promotion, "tag_commit", return_value=SHA),
        ):
            self.assertEqual(promotion.resolve(SHA, 1, "push", "true", TAG, "0.2.1", "", ""),
                             ("0.2.1", TAG, "true"))
            self.assertEqual(promotion.resolve(SHA, 2, "push", "", "", "", TAG, TAG)[-1], "true")
            self.assertEqual(promotion.resolve(SHA, 1, "workflow_dispatch", "", "", "", TAG, TAG)[-1], "true")
            with self.assertRaisesRegex(ValueError, "disagree"):
                promotion.resolve(SHA, 1, "push", "true", TAG, "0.2.0", "", "")
        with (
            patch.object(promotion, "api", return_value=RELEASE),
            patch.object(promotion, "tag_commit", return_value="b" * 40),
        ):
            with self.assertRaisesRegex(ValueError, "does not point"):
                promotion.resolve(SHA, 2, "push", "", "", "", TAG, TAG)
        with patch.object(promotion, "api", return_value={**RELEASE, "draft": True}):
            with self.assertRaisesRegex(ValueError, "published stable"):
                promotion.resolve(SHA, 1, "push", "true", TAG, "0.2.1", "", "")

    def test_annotated_tag_and_competing_releases(self):
        responses = {
            "releases?per_page=100": [[RELEASE, {**RELEASE, "tag_name": "v0.2.11"}],
                                      [{**RELEASE, "tag_name": "v1.0.0", "prerelease": True}]],
            "git/ref/tags/v0.2.11": {"object": {"type": "tag", "sha": "c" * 40}},
            f"git/tags/{'c' * 40}": {"object": {"type": "commit", "sha": SHA}},
        }
        with patch.object(promotion, "api", side_effect=lambda path, **_: responses[path]):
            self.assertEqual(promotion.latest_official(), "v0.2.11")
            with self.assertRaisesRegex(ValueError, "different official release"):
                promotion.ensure_latest(TAG, SHA)
            promotion.ensure_latest("v0.2.11", SHA)

    def test_publisher_requires_matching_verified_digest_and_overlay(self):
        ref = f"ghcr.io/{REPO}/cms-publisher@sha256:" + "3" * 64
        with bundle(META) as previous:
            self.assertEqual(promotion.publisher_bundle(previous, REPO), {})
        for env in (f"PUBLISHER_IMAGE={ref}\n", f"PUBLISHER_IMAGE={API}\n"):
            output = io.BytesIO()
            with tarfile.open(fileobj=output, mode="w") as archive:
                for name, value in {
                    "promotion.json": json.dumps({**META, "publisher": ref}),
                    "publisher.env": env,
                    "compose.staging-publisher.yml": "synthetic overlay",
                }.items():
                    data = value.encode()
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
            output.seek(0)
            with tarfile.open(fileobj=output) as archive:
                if env.startswith(f"PUBLISHER_IMAGE={ref}"):
                    self.assertEqual(promotion.publisher_bundle(archive, REPO)["publisher.env"], env.encode())
                else:
                    with self.assertRaisesRegex(ValueError, "does not match"):
                        promotion.publisher_bundle(archive, REPO)

    def test_only_owner_dispatch_from_main(self):
        workflows = Path(__file__).resolve().parents[1] / "workflows"
        ci = (workflows / "ci.yml").read_text()
        self.assertNotIn("production", ci)
        prod = (workflows / "production.yml").read_text()
        self.assertEqual(prod.split("\non:\n")[1].split("\njobs:")[0].strip(), "workflow_dispatch:")
        guard = prod.split("if: >-")[1].split("runs-on:")[0]
        self.assertEqual(" ".join(guard.split()), (
            "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && "
            "github.actor == github.repository_owner && github.triggering_actor == github.repository_owner && "
            "github.run_attempt == 1"))
        for setting in ("environment: production", "group: production-deploy", "cancel-in-progress: false"):
            self.assertIn(setting, prod)

    def test_reject_other_branches_sha_events_and_workflows(self):
        self.assertTrue(promotion.successful_run(RUN, SHA))
        for key, value in (("head_branch", "feature"), ("head_sha", "b" * 40), ("event", "pull_request"),
                           ("path", "other.yml"), ("status", "in_progress"), ("conclusion", "failure")):
            self.assertFalse(promotion.successful_run({**RUN, key: value}, SHA))

    def setUp(self):
        self.runs = [RUN]
        self.jobs = [JOB]
        self.artifacts = [ART]

    def responses(self, endpoint, **_):
        if endpoint.startswith("actions/workflows/ci.yml/runs?"):
            self.assertIn(f"head_sha={SHA}", endpoint)
            return [{"workflow_runs": self.runs}]
        if endpoint.endswith("/jobs?filter=all&per_page=100"):
            return [{"jobs": self.jobs}]
        if "/artifacts?" in endpoint:
            return [{"artifacts": self.artifacts}]
        return {"actions/runs/41": RUN, "actions/runs/94": {"created_at": "synthetic-date"},
                f"releases/tags/{TAG}": RELEASE}[endpoint]

    def test_no_fallback_to_previous_release_or_skipped_staging(self):
        with patch.object(promotion, "api", side_effect=self.responses):
            self.runs = [{**RUN, "head_sha": "b" * 40}, {**RUN, "status": "in_progress"}]
            with self.assertRaisesRegex(ValueError, "No successful main staging"):
                promotion.select_staging(TAG, SHA)
            self.runs = [RUN]
            for state in ("failure", "skipped", "cancelled"):
                self.jobs = [{**JOB, "conclusion": state}]
                with self.assertRaisesRegex(ValueError, "No successful main staging"):
                    promotion.select_staging(TAG, SHA)

    def test_missing_expired_and_wrong_artifact(self):
        with patch.object(promotion, "api", side_effect=self.responses):
            for artifacts in ([], [{**ART, "expired": True}], [{**ART, "name": "api-contract"}]):
                self.artifacts = artifacts
                with self.assertRaisesRegex(ValueError, promotion.ARTIFACT):
                    promotion.select_staging(TAG, SHA)

    def test_newest_usable_run_of_same_commit(self):
        self.runs = [RUN, {**RUN, "id": 42}, {**RUN, "id": 43}]
        with (patch.object(promotion, "api", side_effect=self.responses),
              patch.object(promotion, "active_artifact", side_effect=[None, 80])):
            self.assertEqual(promotion.select_staging(TAG, SHA)[0]["id"], 42)

    def test_digest_identity_and_staging_attempt(self):
        meta = {"run_id": 41, "attempt": 1, "sha": SHA, "tag": TAG, "api": API, "web": WEB}
        with bundle(meta) as archive:
            self.assertEqual(promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}),
                             (b"synthetic compose", IMAGES.encode()))
            with self.assertRaisesRegex(ValueError, "did not complete"):
                promotion.read_bundle(archive, REPO, 41, SHA, TAG, {2})
        with bundle({**meta, "tag": ""}) as archive, self.assertRaisesRegex(ValueError, "identity"):
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1})
        with bundle(meta, IMAGES.replace(WEB, WEB[:-1] + "3")) as archive, self.assertRaises(ValueError):
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1})
        with bundle(meta, IMAGES.replace("@sha256:", ":main#")) as archive, self.assertRaises(ValueError):
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1})
        with bundle(None) as archive:
            promotion.read_bundle(archive, REPO, 41, "240ff5045d2e7c02419cd84f904920da47cc22ba", "v0.2.0", {1})
            with self.assertRaises(ValueError):
                promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1})

    def prepare_fixture(self, path):
        def download(command, **_):
            self.assertEqual(command[3], "41")
            with bundle(META) as archive:
                (path / "release.tar").write_bytes(archive.fileobj.getvalue())

        with (
            patch.dict(promotion.os.environ, {"GITHUB_REPOSITORY": REPO, "GITHUB_RUN_ID": "94"}),
            patch.object(promotion, "api", side_effect=self.responses),
            patch.object(promotion, "latest_official", return_value=TAG),
            patch.object(promotion, "tag_commit", return_value=SHA),
            patch.object(promotion.subprocess, "run", side_effect=download),
            patch("builtins.print"),
        ):
            promotion.prepare(SimpleNamespace(directory=path))

    def test_repeated_dispatch_preserves_verified_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            for attempt in ("first", "repeat"):
                path = Path(temporary) / attempt
                self.prepare_fixture(path)
                with tarfile.open(path / "production.tar") as production:
                    self.assertEqual(promotion.read_member(production, "images.env"), IMAGES.encode())
                    self.assertEqual(promotion.read_member(production, "compose.yml"), b"synthetic compose")
                    self.assertEqual(promotion.read_member(production, "release-version"), f"{TAG} {SHA}\n".encode())

    def test_changed_release_or_artifact_blocks_preparation(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary)
            with (patch.object(promotion, "active_artifact", side_effect=[78, 79]),
                  self.assertRaisesRegex(ValueError, "changed during download")):
                self.prepare_fixture(path / "replaced")
            with (patch.object(promotion, "ensure_latest", side_effect=ValueError("new release")),
                  self.assertRaisesRegex(ValueError, "new release")):
                self.prepare_fixture(path / "superseded")
            with patch.dict(RELEASE, published_at="tomorrow"), self.assertRaisesRegex(ValueError, "after dispatch"):
                self.prepare_fixture(path / "queued")
            self.assertFalse(list(path.rglob("production.tar")))


if __name__ == "__main__":
    unittest.main()
