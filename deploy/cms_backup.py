"""Verified PostgreSQL + CMS archives. Uses the caller's deployment lock."""
import json
import re
import signal
import stat
import tarfile
import tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path, PurePosixPath

STORES = ("bar", "italia", "chooser")
SITES = ("beer-bar", "restaurant", "chooser")
NAME = re.compile(r"(staging|production)-cms-(daily|before)-\d{8}T\d{12}Z-([a-f0-9]{64})\.tar")


def enabled(root):
    config = root / ".env"
    return config.is_file() and "CMS_FULL_BACKUP=1" in config.read_text().splitlines()


def tree(content):
    result = {}
    for site in STORES:
        store = content / site
        if store.is_symlink() or not store.is_dir():
            raise ValueError("Missing or unsafe CMS store")
        for path in [store, *sorted(store.rglob("*"))]:
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                if path.name == ".publishing":
                    raise ValueError("A CMS publication still holds its store lock")
                result[path.relative_to(content).as_posix()] = None
            elif stat.S_ISREG(info.st_mode):
                result[path.relative_to(content).as_posix()] = info.st_size
            else:
                raise ValueError("Unexpected non-regular CMS object")
    return result


def estimate(content):
    return sum(size or 0 for size in tree(content).values())


def pack(path, dump, content, checksums, revision, inventory):
    with tarfile.open(path, "x:") as archive:
        archive.add(dump, "database.dump", recursive=False)
        for name in inventory:
            archive.add(content / name, "content/" + name, recursive=False)
        manifest = path.parent / "manifest.json"
        manifest.write_text(json.dumps({"format": 1, "revision": revision, "checksums": checksums}, sort_keys=True))
        archive.add(manifest, "manifest.json", recursive=False)


def extract(path, destination, checksum):
    with tarfile.open(path, "r:") as archive:
        members = archive.getmembers()
        seen = set()
        for member in members:
            name = member.name
            parts = PurePosixPath(name).parts
            if (name in seen or name != "/".join(parts) or ".." in parts or
                    not (member.isfile() or member.isdir()) or
                    not (name in {"manifest.json", "database.dump"} and member.isfile() or
                         len(parts) >= 2 and parts[0] == "content" and parts[1] in STORES)):
                raise ValueError("Unsafe CMS archive member")
            seen.add(name)
        archive.extractall(destination, filter="data")
    manifest = json.loads((destination / "manifest.json").read_text())
    root = destination / "content"
    inventory = tree(root)
    calculated = {"database.dump": checksum(destination / "database.dump")}
    calculated.update({"content/" + name: checksum(root / name)
                       for name, size in inventory.items() if size is not None})
    if manifest.get("format") != 1 or manifest.get("checksums") != calculated:
        raise ValueError("CMS archive checksum mismatch")
    revision = manifest.get("revision")
    if not isinstance(revision, str) or not re.fullmatch(r"[a-zA-Z0-9_]{1,64}", revision):
        raise ValueError("Invalid database revision in CMS archive")
    return revision


def verify(job, path, checksum, destination=None):
    match = NAME.fullmatch(path.name)
    if not match or match[1] != job.env or match[3] != checksum(path):
        raise ValueError("CMS archive identity or checksum mismatch")
    job.space(path.stat().st_size * 3)
    with tempfile.TemporaryDirectory(dir=job.directory) as tmp:
        isolated = Path(tmp)
        revision = extract(path, isolated, checksum)
        job.restore(isolated / "database.dump", legacy_revision=revision, validate_cms=True)
        if destination is not None:
            # Export verified data to a new directory. No active storage is replaced.
            destination.mkdir(mode=0o700, exist_ok=False)
            (isolated / "content").rename(destination / "content")
            (isolated / "database.dump").rename(destination / "database.dump")
            (isolated / "manifest.json").rename(destination / "manifest.json")


def active_publishers(job, run):
    return run(["docker", "ps", "-q", "--filter", f"label=com.docker.compose.project={job.project}",
                "--filter", "label=com.docker.compose.service=cms-publisher"], timeout=30).split()


@contextmanager
def quiet_publisher(job, kind, run):
    active = active_publishers(job, run)
    if active and (kind != "daily" or len(active) != 1):
        raise ValueError("CMS writer must be stopped before a consistent backup")
    if not active:
        yield
        return
    container = active[0].decode("ascii")
    if not re.fullmatch(r"[a-f0-9]{12,64}", container):
        raise ValueError("Invalid publisher container identity")
    def interrupt(signum, frame):
        raise InterruptedError("CMS backup interrupted")

    handlers = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        run(["docker", "stop", "--time", "25", container], timeout=40)
        if active_publishers(job, run):
            raise ValueError("CMS publisher did not stop")
        yield
    finally:
        try:
            # Docker start is idempotent for this exact container. Recovery
            # must not depend on a second project-wide inventory succeeding.
            for sig in handlers:
                signal.signal(sig, signal.SIG_IGN)
            run(["docker", "start", container], timeout=30)
        finally:
            for sig, handler in handlers.items():
                signal.signal(sig, handler)


def create(job, kind, checksum, commit, run, stamp):
    import fcntl

    content = job.root / "public-sites/content"
    if content.is_symlink() or content.resolve() != content:
        raise ValueError("CMS content must belong to this deployment root")
    with ExitStack() as locks:
        for site in SITES:
            # Public rollout may seed content. Lock the same files during the snapshot.
            handle = locks.enter_context((content.parent / site / "rollout.lock").open("rb"))
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        job.verify_backup_space()
        inventory = tree(content)
        job.space(3 * (estimate(content) + int(job.sql("booking", "SELECT pg_database_size(current_database())"))))
        locks.enter_context(quiet_publisher(job, kind, run))
        inventory = tree(content)
        def files():
            return {"content/" + name: checksum(content / name)
                    for name, size in tree(content).items() if size is not None}
        before = files()
        revision = job.sql("booking", "SELECT version_num FROM alembic_version")
        with tempfile.TemporaryDirectory(dir=job.directory) as tmp:
            directory = Path(tmp)
            dump = directory / "database.dump"
            with dump.open("xb") as stream:
                job.db("pg_dump", "-U", "booking", "-d", "booking", "-Fc", stdout=stream)
            if revision != job.sql("booking", "SELECT version_num FROM alembic_version"):
                raise ValueError("Database revision changed during CMS backup")
            candidate = directory / "archive"
            pack(candidate, dump, content, before | {"database.dump": checksum(dump)}, revision, inventory)
            if tree(content) != inventory or files() != before:
                raise ValueError("CMS files changed during the database snapshot")
            final = job.directory / f"{job.env}-cms-{kind}-{stamp}-{checksum(candidate)}.tar"
            candidate = candidate.rename(directory / final.name)
            verify(job, candidate, checksum)
            commit(candidate, final)
    return final

