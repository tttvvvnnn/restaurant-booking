#!/usr/bin/env python3
"""Read-only change and staging plan. Prints JSON and does not invoke Docker."""

import argparse
import json
import re
import subprocess
from pathlib import Path

SITES = {"beer-bar", "restaurant", "chooser"}
IMAGES = {
    "api": {"backend", "telegram", "migrations", "infra"},
    "web": {"frontend", "infra"},
    "cms-preview": {"preview", "shared-sites", "infra"},
    "cms-publisher": {"publisher", "shared-sites", "infra"},
    **{f"public-{site}": {site, "shared-sites", "infra"} for site in SITES},
}
ALL = set().union(*IMAGES.values(), {"documentation", "api-contract"})
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r".+@sha256:[0-9a-f]{64}")


def classify(path):
    if path.startswith("docs/") or path in {"README.md", "AGENTS.md", "CHANGELOG.md", "SPEC.md"}:
        return {"documentation"}
    if path in {"backend/openapi.json", "frontend/src/api-schema.d.ts"}:
        return {"api-contract", "backend", "frontend"}
    if path.startswith(("backend/migrations/", "backend/alembic.ini")):
        return {"backend", "telegram", "migrations", "api-contract"}
    if path.startswith("backend/"):
        return {"backend", "telegram", "api-contract"}
    if path.startswith("frontend/"):
        return {"frontend"}
    if path.startswith(("websites/preview/", "websites/Dockerfile.preview")):
        return {"preview"}
    if path in {"websites/tools/publisher.mjs", "websites/Dockerfile.publisher"}:
        return {"publisher"}
    if path.startswith("websites/"):
        site = path.split("/")[1]
        return {site} if site in SITES else SITES | {"shared-sites", "preview", "publisher"}
    return ALL


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def changed(base, head, *, merge_base=False):
    if not all(SHA.fullmatch(sha or "") for sha in (base, head)):
        return ALL
    try:
        if merge_base:
            base = git("merge-base", base, head).decode().strip()
        paths = git("diff", "--no-renames", "--name-only", "-z", base, head, "--")
    except subprocess.CalledProcessError:
        return ALL
    return set().union(*(classify(path.decode("utf-8", "surrogateescape"))
                         for path in paths.split(b"\0") if path))


def successful_state(state):
    if not isinstance(state, dict) or state.get("environment") != "staging" or state.get("status") != "healthy":
        return False
    if not isinstance(state.get("sha"), str) or not SHA.fullmatch(state["sha"]):
        return False
    images = state.get("images")
    return isinstance(images, dict) and images.keys() == IMAGES.keys() and all(
        isinstance(value, str) and DIGEST.fullmatch(value) for value in images.values()
    )


def plan(head, *, base=None, merge_base=False, state=None, staging=False):
    if staging:
        base = state["sha"] if successful_state(state) else None
        if base:
            try:
                git("merge-base", "--is-ancestor", base, head)
            except subprocess.CalledProcessError:
                return {"blocked": "candidate is not a descendant of the last healthy deployment"}
    affected = changed(base, head, merge_base=merge_base)
    build = sorted(image for image, inputs in IMAGES.items() if affected & inputs)
    checks = affected - {"documentation"}
    if checks & {"backend", "frontend", "api-contract", "migrations"}:
        checks.add("booking-integration")
    if checks & {"preview", "publisher"}:
        checks.add("cms-integration")
    return {
        "sha": head,
        "base": base,
        "components": sorted(affected),
        "checks": sorted(checks),
        "build": build,
        "reuse": (
            {image: state["images"][image] for image in sorted(IMAGES.keys() - set(build))}
            if staging and base else {}
        ),
        "manual_rollback_review": "migrations" in affected,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--head", required=True)
    parser.add_argument("--base")
    parser.add_argument("--merge-base", action="store_true")
    parser.add_argument("--staging", action="store_true")
    parser.add_argument("--manifest", type=Path)
    args = parser.parse_args()
    if not SHA.fullmatch(args.head):
        parser.error("--head must be a full Git SHA")
    state = None
    if args.manifest:
        if not args.staging:
            parser.error("--manifest requires --staging")
        try:
            state = json.loads(args.manifest.read_text())
        except (OSError, ValueError):
            pass
    result = plan(args.head, base=args.base, merge_base=args.merge_base, state=state, staging=args.staging)
    print(json.dumps(result, indent=2))
    return int("blocked" in result)


if __name__ == "__main__":
    raise SystemExit(main())

