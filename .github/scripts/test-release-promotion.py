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
       "status": "in_progress", "conclusion": None}
RELEASE = {"tag_name": TAG, "draft": False, "prerelease": False, "published_at": "synthetic-date"}
ENV = {"can_admins_bypass": False, "protection_rules": [{"type": "required_reviewers", "reviewers": [{}]}]}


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

    def test_production_approval_fail_closed(self):
        approved = {"state": "approved", "environments": [{"name": "production"}]}
        promotion.approval(ENV, [approved])
        for env, reviews in (
            (ENV, []), (ENV, [{**approved, "environments": [{"name": "staging"}]}]),
            (ENV, [approved, {**approved, "state": "rejected"}]),
            ({**ENV, "can_admins_bypass": True}, [approved]),
            ({**ENV, "protection_rules": []}, [approved]),
        ):
            with self.subTest(env=env, reviews=reviews), self.assertRaises(ValueError):
                promotion.approval(env, reviews)

    def test_staging_status_and_manual_retry(self):
        self.assertEqual(promotion.staged_run(RUN, SHA, False), SHA)
        with self.assertRaisesRegex(ValueError, "finish"):
            promotion.staged_run(RUN, "", True)
        completed = {**RUN, "status": "completed", "conclusion": "failure"}
        self.assertEqual(promotion.staged_run(completed, "", True), SHA)
        with self.assertRaises(ValueError):
            promotion.staged_run({**completed, "head_branch": "feature"}, "", True)

    def test_digest_identity_and_staging_attempt(self):
        meta = {"run_id": 41, "attempt": 1, "sha": SHA, "tag": TAG, "api": API, "web": WEB}
        with bundle(meta) as archive:
            self.assertEqual(promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}, False),
                             (b"synthetic compose", IMAGES.encode()))
            with self.assertRaisesRegex(ValueError, "did not complete"):
                promotion.read_bundle(archive, REPO, 41, SHA, TAG, {2}, False)
        with bundle({**meta, "tag": ""}) as archive, self.assertRaisesRegex(ValueError, "identity"):
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}, False)
        with bundle(meta, IMAGES.replace(WEB, WEB[:-1] + "3")) as archive, self.assertRaises(ValueError):
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}, False)
        with bundle(meta, IMAGES.replace("@sha256:", ":main#")) as archive, self.assertRaises(ValueError):
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}, False)
        with bundle(None) as archive:
            promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}, True)
            with self.assertRaises(ValueError):
                promotion.read_bundle(archive, REPO, 41, SHA, TAG, {1}, False)

    def test_prepare_preserves_staging_bytes_and_blocks_failed_staging(self):
        run = {**RUN, "status": "completed", "conclusion": "failure"}
        list_jobs = [{"jobs": [{"name": "staging", "conclusion": "failure", "run_attempt": 2}]}]
        meta = {"run_id": 41, "attempt": 1, "sha": SHA, "tag": TAG, "api": API, "web": WEB}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary)
            args = SimpleNamespace(run=41, directory=path, sha="", tag="", manual=True)
            with bundle(meta) as archive:
                (path / "release.tar").write_bytes(archive.fileobj.getvalue())

            def responses(endpoint, **_):
                return list_jobs if "/jobs?" in endpoint else run

            with (
                patch.dict(promotion.os.environ, {"GITHUB_REPOSITORY": REPO}),
                patch.object(promotion, "api", side_effect=responses),
                patch.object(promotion, "latest_official", return_value=TAG),
                patch.object(promotion, "ensure_latest"),
                patch.object(promotion.subprocess, "run") as download,
                patch("builtins.print"),
            ):
                with self.assertRaisesRegex(ValueError, "No successful staging"):
                    promotion.prepare(args)
                download.assert_not_called()
                list_jobs.append({"jobs": [{"name": "staging", "conclusion": "success", "run_attempt": 1}]})
                promotion.prepare(args)
                download.assert_called_once()
            with tarfile.open(path / "production.tar") as production:
                self.assertEqual(promotion.read_member(production, "images.env"), IMAGES.encode())
                self.assertEqual(promotion.read_member(production, "compose.yml"), b"synthetic compose")
                self.assertEqual(promotion.read_member(production, "release-version"), f"{TAG} {SHA}\n".encode())


if __name__ == "__main__":
    unittest.main()
