"""Verify official GitHub releases and the exact staging bundle used in production."""

import argparse
import io
import json
import os
import re
import subprocess
import tarfile
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen

TAG = re.compile(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", re.ASCII)
SHA = re.compile(r"[0-9a-f]{40}")
ARTIFACT = "verified-isolated-staging-release"
SCRIPTS = ("release.sh", "receive.sh", "backup.sh", "restore.sh")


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


def approval(environment, reviews):
    reviewers = [rule.get("reviewers") for rule in environment.get("protection_rules", [])
                 if rule["type"] == "required_reviewers"]
    require(any(reviewers), "Configure Required reviewers on GitHub Environment production")
    require(environment.get("can_admins_bypass") is False,
            "Disable administrator bypass on GitHub Environment production")
    states = {review["state"] for review in reviews
              if any(env["name"] == "production" for env in review["environments"])}
    require("rejected" not in states, "Production was rejected in this workflow run")
    require("approved" in states, "No GitHub approval recorded for production")


def staged_run(run, sha, manual):
    require(run["head_branch"] == "main" and run["path"] == ".github/workflows/ci.yml",
            "The staging bundle must come from the main CI workflow")
    require(SHA.fullmatch(run["head_sha"]) and (not sha or run["head_sha"] == sha),
            "Staging run SHA does not match")
    require(not manual or run["status"] == "completed", "Wait for the staging workflow to finish")
    return run["head_sha"]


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


def read_bundle(archive, repository, run_id, sha, tag, attempts, manual):
    compose = read_member(archive, "compose.yml")
    image_env = read_member(archive, "images.env")
    api_image, web_image = images(image_env.decode(), repository)
    if "promotion.json" in archive.getnames():
        meta = json.loads(read_member(archive, "promotion.json"))
        require(meta == {"run_id": run_id, "attempt": meta.get("attempt"), "sha": sha, "tag": tag,
                         "api": api_image, "web": web_image}, "Staging bundle identity does not match")
        require(type(meta["attempt"]) is int and meta["attempt"] in attempts,
                "The artifact's staging attempt did not complete successfully")
    else:
        require(manual and attempts, "A verified staging bundle with promotion metadata is required")
    return compose, image_env


def prepare(args):
    repo = os.environ["GITHUB_REPOSITORY"]
    run = api(f"actions/runs/{args.run}")
    sha = staged_run(run, args.sha, args.manual)
    jobs = api(f"actions/runs/{args.run}/jobs?filter=all&per_page=100", paginate=True)
    attempts = {j["run_attempt"] for page in jobs for j in page["jobs"]
                if j["name"] == "staging" and j["conclusion"] == "success"}
    require(attempts, "No successful staging deployment was found")
    tag = args.tag or latest_official()
    ensure_latest(tag, sha)
    args.directory.mkdir(parents=True, exist_ok=True)
    subprocess.run(["gh", "run", "download", str(args.run), "--repo", repo, "--name", ARTIFACT,
                    "--dir", str(args.directory)], check=True)
    with tarfile.open(args.directory / "release.tar", "r:") as staged:
        compose, image_env = read_bundle(staged, repo, args.run, sha, tag, attempts, args.manual)
    # Keep the verified Compose file and digest bytes. Always use the current safe rollback scripts.
    with tarfile.open(args.directory / "production.tar", "w") as bundle:
        for name, data in {"compose.yml": compose, "images.env": image_env,
                           "release-version": f"{tag} {sha}\n".encode()}.items():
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
    review = commands.add_parser("approval")
    review.add_argument("run", type=int)
    stage = commands.add_parser("prepare")
    stage.add_argument("run", type=int)
    stage.add_argument("directory", type=Path)
    stage.add_argument("--manual", action="store_true")
    stage.add_argument("--tag", default="")
    stage.add_argument("--sha", default="")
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
        elif args.command == "approval":
            approval(api("environments/production"), api(f"actions/runs/{args.run}/approvals"))
        elif args.command == "prepare":
            prepare(args)
        else:
            ensure_latest(args.tag, args.sha)
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"Production gate: {error}\n")


if __name__ == "__main__":
    main()
