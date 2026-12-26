"""Staging rollout transaction. A runtime adapter is required; no live entry point."""

from __future__ import annotations

import json
import os
import re
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol

CORE = {
    "api": ("api", "bot", "notifications"),
    "web": ("web",),
    "cms-preview": ("cms-preview",),
    "cms-publisher": ("cms-publisher",),
}
PUBLIC = {"public-beer-bar", "public-restaurant", "public-chooser"}
IMAGES = CORE.keys() | PUBLIC
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[a-z0-9./:_-]+@sha256:[a-f0-9]{64}")


class Blocked(RuntimeError):
    """The rollout needs operator attention before proceeding."""


class Runtime(Protocol):
    def verify_candidate(self, candidate: dict) -> None:
        """Verify source, required CI, digest provenance and current main tip."""
    def is_ancestor(self, base: str, candidate: str) -> bool: ...
    def schema(self) -> list[str]: ...
    def public_digests(self) -> dict[str, str]:
        """Read verified current digests from the independent public-sites rollout."""
    def publisher_running(self) -> bool:
        """Observe the running publisher in the staging Compose project."""
    def backup(self) -> None: ...
    def stop(self, services: tuple[str, ...]) -> None: ...
    def migrate(self, manifest: dict) -> None: ...
    def replace(self, manifest: dict, services: tuple[str, ...]) -> None:
        """Replace only the named services, using Compose up --no-deps."""
    def healthy(self, manifest: dict, services: tuple[str, ...]) -> None:
        """Verify expected image identities and health, including public attestations."""


def validate(manifest: dict) -> None:
    if manifest.get("environment") != "staging" or not SHA.fullmatch(manifest.get("sha", "")):
        raise Blocked("Invalid staging Git identity")
    if not manifest.get("release_id") or not manifest.get("configuration"):
        raise Blocked("Release and runtime configuration identities are required")
    images, versions = manifest.get("images", {}), manifest.get("versions", {})
    if set(images) != IMAGES or set(versions) != IMAGES:
        raise Blocked("A complete component manifest is required")
    if not all(DIGEST.fullmatch(image) for image in images.values()) or not all(versions.values()):
        raise Blocked("Every component requires a digest and version")
    schema = manifest.get("schema")
    if not isinstance(schema, list) or not schema or not all(isinstance(item, str) and item for item in schema):
        raise Blocked("Expected Alembic revisions are required")
    enabled = manifest.get("enabled")
    known = {service for services in CORE.values() for service in services}
    if not isinstance(enabled, list) or not {"api", "web"} <= set(enabled) <= known:
        raise Blocked("Invalid enabled Compose service set")


def load(path: Path) -> dict | None:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


def sync_directory(path: Path) -> None:
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def atomic_write(path: Path, data: dict) -> None:
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            json.dump(data, handle, sort_keys=True)
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        temporary.replace(path)
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def locked(path: Path):
    # The Linux adapter must supply the existing deploy.lock, shared with release.sh.
    with path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def services(manifest: dict, images) -> tuple[str, ...]:
    enabled = set(manifest["enabled"])
    return tuple(service for image in CORE if image in images for service in CORE[image] if service in enabled)


def verify_public(runtime: Runtime, manifest: dict) -> None:
    expected = {site: manifest["images"][site] for site in PUBLIC}
    try:
        actual = runtime.public_digests()
    except Exception as exc:
        raise Blocked("Independent public-site state could not be verified") from exc
    if actual != expected:
        raise Blocked("Independent public-site state does not match the manifest")


def check(runtime: Runtime, manifest: dict, *, public: bool = True) -> None:
    if public:
        verify_public(runtime, manifest)
    if set(runtime.schema()) != set(manifest["schema"]):
        raise Blocked("The database schema differs from the manifest")
    sites = sorted(PUBLIC) if public else []
    runtime.healthy(manifest, ("db", *services(manifest, CORE), *sites))


def recover(runtime: Runtime, pending: dict, current: dict) -> None:
    if current["release_id"] == pending["candidate"]["release_id"]:
        # Commit completed before interruption. Verify it and clear the journal.
        check(runtime, current)
        return
    if current != pending["previous"]:
        raise Blocked("Interrupted rollout does not match the healthy manifest")
    if pending["phase"] == "migrating" or set(runtime.schema()) != set(current["schema"]):
        raise Blocked("Migration may have changed the schema; automatic rollback is blocked")
    if pending["services"]:
        runtime.replace(current, tuple(pending["services"]))
    check(runtime, current)


def rollout(runtime: Runtime, state: Path, lock: Path, candidate: dict, *, migrations_changed: bool) -> str:
    """Apply a verified candidate or restore the last healthy state under the shared lock."""
    validate(candidate)
    with locked(lock):
        current_file, previous_file, journal = (
            state / "current.json", state / "previous.json", state / "pending.json"
        )
        current = load(current_file)
        if current is None or current.get("status") != "healthy":
            raise Blocked("Bootstrap requires a verified baseline from the existing deployment")
        validate(current)
        runtime.verify_candidate(candidate)
        if not runtime.is_ancestor(current["sha"], candidate["sha"]):
            raise Blocked("Candidate is older than or diverges from the last healthy SHA")
        interrupted = load(journal)
        if interrupted:
            recover(runtime, interrupted, current)
            journal.unlink()
            sync_directory(state)
        if current["sha"] == candidate["sha"]:
            keys = ("images", "versions", "schema", "configuration", "enabled")
            if any(current[key] != candidate[key] for key in keys):
                raise Blocked("Conflicting manifest for an already deployed SHA")
            check(runtime, current)
            return "unchanged"
        if current["release_id"] == candidate["release_id"]:
            raise Blocked("Release ID already belongs to a different SHA")
        if current["configuration"] != candidate["configuration"] or current["enabled"] != candidate["enabled"]:
            raise Blocked("Changed runtime configuration requires the existing rollout procedure")

        verify_public(runtime, candidate)
        check(runtime, current, public=False)
        changed = {image for image in IMAGES if current["images"][image] != candidate["images"][image]}
        for image in IMAGES - changed:
            if current["versions"][image] != candidate["versions"][image]:
                raise Blocked("Unchanged image digest must retain its version")
        full = migrations_changed or set(current["schema"]) != set(candidate["schema"])
        if full and "api" not in changed:
            raise Blocked("A schema rollout requires a new verified API image")
        targets = services(candidate, CORE if full else changed)
        pending = {"previous": current, "candidate": candidate, "services": targets, "phase": "applying"}
        atomic_write(journal, pending)
        try:
            if full:
                workers = tuple(service for service in ("bot", "notifications") if service in targets)
                if runtime.publisher_running():
                    workers += ("cms-publisher",)
                if workers:
                    runtime.stop(workers)
                if runtime.publisher_running():
                    raise Blocked("CMS publisher is still running; backup and migration are blocked")
                runtime.backup()
                pending["phase"] = "migrating"
                atomic_write(journal, pending)
                runtime.migrate(candidate)
            if targets:
                runtime.replace(candidate, targets)
            check(runtime, candidate)
            runtime.verify_candidate(candidate)
            atomic_write(previous_file, current)
            atomic_write(current_file, candidate | {
                "status": "healthy",
                "deployed_at": datetime.now(timezone.utc).isoformat(),
            })
        except Exception:
            # Even a failed atomic-write call may have replaced current.json.
            installed = load(current_file)
            recover(runtime, pending, installed)
            journal.unlink()
            sync_directory(state)
            raise
        journal.unlink()
        sync_directory(state)
        return "full" if full else "partial"

