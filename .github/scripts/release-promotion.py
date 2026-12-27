"""Verify official GitHub releases and the exact staging bundle used in production."""

import argparse
import io
import json
import os
import re
import subprocess
import sys
import tarfile
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen

TAG = re.compile(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", re.ASCII)
SHA = re.compile(r"[0-9a-f]{40}")
ARTIFACT = "verified-isolated-staging-release"
SCRIPTS = ("release.sh", "receive.sh", "backup.sh", "backup.py", "cms_backup.py", "restore.sh")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def output(*command):
    return subprocess.check_output(command, text=True).strip()


def api(path, paginate=False):
    url = f"https://api.github.com/repos/{os.environ['GITHUB_REPOSITORY']}/{path}"
    pages = []
    while url:
        require(urlparse(url).scheme == "https" and urlparse(url).netloc == "api.github.com",
                "Unexpected GitHub API pagination origin")
        request = Request(url, headers={"Authorization": f"Bearer {os.environ['GH_TOKEN']}",
                                        "Accept": "application/vnd.github+json"})
        with urlopen(request, timeout=10) as response:
            data = json.load(response)
            if not paginate:
                return data
            pages.append(data)
            following = re.search(r'<([^>]+)>; rel="next"', response.headers.get("Link", ""))
            url = following[1] if following else ""
    return pages


def version_key(tag):
    match = TAG.fullmatch(tag)
    if match is None:
        raise ValueError("Invalid official release tag")
    return tuple(map(int, match.groups()))


def published(release):
    return (not release["draft"] and not release["prerelease"]
            and bool(release["published_at"]) and TAG.fullmatch(release["tag_name"]))


def tag_commit(tag):
    reference = api(f"git/ref/tags/{tag}")["object"]
    for _ in range(5):
        require(SHA.fullmatch(reference["sha"]), "Invalid Git object SHA")
        if reference["type"] == "commit":
            return reference["sha"]
        require(reference["type"] == "tag", "Official tag must refer to a commit")
        reference = api(f"git/tags/{reference['sha']}")["object"]
    raise ValueError("Too many annotated tag indirections")


def latest_official():
    pages = api("releases?per_page=100", paginate=True)
    tags = [r["tag_name"] for page in pages for r in page if published(r)]
    require(tags, "No published stable release")
    return max(tags, key=version_key)


def ensure_latest(tag, sha):
    version_key(tag)
    require(latest_official() == tag, "A different official release is current; production blocked")
    require(tag_commit(tag) == sha, "Official release tag does not match staging SHA")


def resolve(sha, attempt, event, created, tag, version, nearest, exact):
    if created == "true":
        version_key(tag)
        require(tag == f"v{version}", "Release Please version and tag disagree")
    elif exact and (attempt > 1 or event == "workflow_dispatch"):
        tag = exact
    else:
        return (f"{nearest[1:] if nearest else '0.0.0'}+sha.{sha[:7]}", "", "false")
    release = api(f"releases/tags/{tag}")
    require(published(release) and release["tag_name"] == tag, "Expected a published stable GitHub Release")
    require(tag_commit(tag) == sha, "Release Please or recovery tag does not point to this build SHA")
    return (tag[1:], tag, "true")


def successful_run(run, sha):
    return (run["head_branch"] == "main" and run["path"] == ".github/workflows/ci.yml"
            and run["event"] in ("push", "workflow_dispatch") and run["head_sha"] == sha
            and run["status"] == "completed" and run["conclusion"] == "success")


def staging_attempts(run_id):
    jobs = api(f"actions/runs/{run_id}/jobs?filter=all&per_page=100", paginate=True)
    return {j["run_attempt"] for page in jobs for j in page["jobs"]
            if j["name"] == "staging" and j["conclusion"] == "success"}


def active_artifact(run_id):
    pages = api(f"actions/runs/{run_id}/artifacts?name={ARTIFACT}&per_page=100", paginate=True)
    ids = [a["id"] for page in pages for a in page["artifacts"]
           if a["name"] == ARTIFACT and not a["expired"]]
    require(len(ids) <= 1, f"Ambiguous {ARTIFACT} in run {run_id}")
    return next(iter(ids), None)


def select_staging(tag, sha):
    pages = api(f"actions/workflows/ci.yml/runs?branch=main&head_sha={sha}&status=success&per_page=100",
                paginate=True)
    runs = [r for page in pages for r in page["workflow_runs"] if successful_run(r, sha)]
    staged = False
    for run in sorted(runs, key=lambda r: r["id"], reverse=True):
        attempts = staging_attempts(run["id"])
        if not attempts:
            continue
        staged = True
        artifact = active_artifact(run["id"])
        if artifact:
            return run, attempts, artifact
    require(staged, f"No successful main staging for {tag} ({sha}). Wait for CI or retry that release run.")
    raise ValueError(f"No active {ARTIFACT} for {tag} ({sha}). Retry staging on that exact release commit.")


def images(content, repository):
    path = re.escape(f"ghcr.io/{repository.lower()}")
    match = re.fullmatch(rf"API_IMAGE=({path}/api@sha256:[a-f0-9]{{64}})\n"
                         rf"WEB_IMAGE=({path}/web@sha256:[a-f0-9]{{64}})\n", content)
    require(match is not None, "Staging images must be the API and web GHCR digest references")
    return match.groups()


def read_member(archive, name):
    members = [member for member in archive.getmembers() if member.name == name]
    require(len(members) == 1 and members[0].isfile() and members[0].size <= 1024 * 1024,
            f"Missing or invalid staging bundle member: {name}")
    with archive.extractfile(members[0]) as source:
        return source.read()


def read_bundle(archive, repository, run_id, sha, tag, attempts):
    compose = read_member(archive, "compose.yml")
    image_env = read_member(archive, "images.env")
    api_image, web_image = images(image_env.decode(), repository)
    if "promotion.json" in archive.getnames():
        meta = json.loads(read_member(archive, "promotion.json"))
        require({k: v for k, v in meta.items() if k != "publisher"} == {"run_id": run_id, "attempt": meta.get("attempt"), "sha": sha, "tag": tag,
                         "api": api_image, "web": web_image}, "Staging bundle identity does not match")
        require(type(meta["attempt"]) is int and meta["attempt"] in attempts,
                "The artifact's staging attempt did not complete successfully")
    else:
        # Only the pre-metadata release can use the original staging format.
        require(tag == "v0.2.0" and sha == "240ff5045d2e7c02419cd84f904920da47cc22ba" and attempts, "A verified staging bundle with promotion metadata is required")
    return compose, image_env


def publisher_bundle(archive, repository):
    if "promotion.json" not in archive.getnames():
        return {}
    meta = json.loads(read_member(archive, "promotion.json"))
    if "publisher" not in meta:
        return {}
    ref = meta["publisher"]
    prefix = re.escape(f"ghcr.io/{repository.lower()}/cms-publisher")
    require(isinstance(ref, str) and re.fullmatch(rf"{prefix}@sha256:[a-f0-9]{{64}}", ref),
            "Publisher image must be pinned to the verified repository")
    env = read_member(archive, "publisher.env")
    require(env == f"PUBLISHER_IMAGE={ref}\n".encode(), "Publisher image does not match staging metadata")
    return {"publisher.env": env,
            "compose.staging-publisher.yml": read_member(archive, "compose.staging-publisher.yml")}


def prepare(args):
    repo = os.environ["GITHUB_REPOSITORY"]
    tag = latest_official()
    sha = tag_commit(tag)
    dispatch = api(f"actions/runs/{os.environ['GITHUB_RUN_ID']}")
    release = api(f"releases/tags/{tag}")
    require(published(release) and release["tag_name"] == tag
            and release["published_at"] <= dispatch["created_at"],
            "Release changed after dispatch. Review staging and start a new production run.")
    run, attempts, artifact = select_staging(tag, sha)
    run_id = run["id"]
    print(f"Selected {tag} ({sha}), staging run {run_id}, artifact {artifact}", file=sys.stderr)
    args.directory.mkdir(parents=True, exist_ok=False)
    subprocess.run(["gh", "run", "download", str(run_id), "--repo", repo, "--name", ARTIFACT,
                    "--dir", str(args.directory)], check=True, stdout=sys.stderr)
    current = api(f"actions/runs/{run_id}")
    require(successful_run(current, sha) and current["run_attempt"] == run["run_attempt"]
            and active_artifact(run_id) == artifact, "Staging run or artifact changed during download")
    with tarfile.open(args.directory / "release.tar", "r:") as staged:
        compose, image_env = read_bundle(staged, repo, run_id, sha, tag, attempts)
        publisher = publisher_bundle(staged, repo)
        if publisher:
            overlay = "compose.staging-publisher.yml"
            require(publisher[overlay] == (Path("deploy") / overlay).read_bytes(),
                    "Publisher overlay differs from the trusted deployment definition")
    ensure_latest(tag, sha)
    # Keep the verified Compose file and digest bytes. Always use the current safe rollback scripts.
    with tarfile.open(args.directory / "production.tar", "w") as bundle:
        for name, data in {"compose.yml": compose, "images.env": image_env,
                           "release-version": f"{tag} {sha}\n".encode(), **publisher}.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            bundle.addfile(member, io.BytesIO(data))
        for name in SCRIPTS:
            bundle.add(Path("deploy") / name, arcname=name)
        bundle.add(Path(__file__), arcname="release-promotion.py")
    print(f"RELEASE_TAG={tag}\nRELEASE_SHA={sha}")


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("resolve")
    stage = commands.add_parser("prepare")
    stage.add_argument("directory", type=Path)
    fresh = commands.add_parser("latest")
    fresh.add_argument("tag")
    fresh.add_argument("sha")
    args = parser.parse_args()
    try:
        if args.command == "resolve":
            sha = os.environ["GITHUB_SHA"]
            tags = [t for t in output("git", "tag", "--points-at", sha).splitlines() if TAG.fullmatch(t)]
            require(len(tags) <= 1, "Multiple stable tags point to the build SHA")
            reachable = [t for t in output("git", "tag", "--merged", sha).splitlines() if TAG.fullmatch(t)]
            version, tag, official = resolve(
                sha, int(os.environ["GITHUB_RUN_ATTEMPT"]), os.environ["GITHUB_EVENT_NAME"],
                os.environ.get("RELEASE_CREATED"), os.environ.get("TAG_NAME"), os.environ.get("VERSION"),
                max(reachable, key=version_key, default=""), next(iter(tags), ""),
            )
            print(f"version={version}\ntag={tag}\nofficial={official}")
        elif args.command == "prepare":
            prepare(args)
        else:
            ensure_latest(args.tag, args.sha)
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"Production gate: {error}\n")


if __name__ == "__main__":
    main()
