"""Plan, authorize and reconcile CMS publications without giving API filesystem access."""
import asyncio
import logging
import os
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta
from json import loads
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx2
from fastapi import APIRouter, FastAPI, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.access import db_now
from app.cms import (
    CATALOGS,
    FIELDS,
    PDF_FIELDS,
    PHOTO_FIELDS,
    SITES,
    Preview,
    PreviewRequest,
    Section,
    Value,
    admin,
    catalog_defaults,
    checked,
    error,
    existing,
    initial,
    no_store,
    section_data,
    site_record,
    view,
)
from app.cms_content import parse_entries
from app.cms_models import CmsPreview, CmsSection, CmsSectionRevision
from app.cms_publication_models import CmsPublication, CmsPublicationAudit
from app.db import engine

router = APIRouter(prefix="/api/v1/cms", tags=["CMS"])
log = logging.getLogger(__name__)
DOMAINS = {"beer-bar": "test.bar.tvpngate.cc", "restaurant": "test.rest.tvpngate.cc"}
KEYS = FIELDS.keys() | CATALOGS.keys()
IN_PROGRESS = ("prepared", "blocked")
Journal = dict[str, object]
Values = dict[str, dict[str, Value]]


class Change(BaseModel):
    section: str
    before: dict[str, Value]
    after: dict[str, Value]


class Comparison(BaseModel):
    version: str
    sections: list[str]
    changes: list[Change]


class Plan(Comparison):
    id: UUID


class PublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sections: list[str] = Field(min_length=1, max_length=len(KEYS))
    revisions: dict[str, int]


class Entry(BaseModel):
    version: str
    sections: list[str]
    publishedAt: datetime | None
    publishedBy: str | None
    current: bool
    summary: str


class Backup(BaseModel):
    id: str
    savedAt: datetime
    savedBy: str | None


class History(BaseModel):
    version: str
    domain: str
    changed: list[str]
    history: list[Entry]
    backups: list[Backup]
    publishedEntries: dict[str, list[str]]


class Rejected(Exception):
    """Writer explicitly rejected the request and supplied no success receipt."""


def publisher_url() -> str:
    deployment = os.getenv("BOOKING_DEPLOY_ENV")
    url = os.getenv("CMS_PUBLISHER_URL", "").rstrip("/")
    if deployment == "restaurant-booking-staging":
        return url
    if (deployment == "restaurant-booking"
            and os.getenv("CMS_PRODUCTION_PUBLISHER_APPROVED") == "1"
            and url == "http://cms-publisher:4191"):
        return url
    return ""


def writer(site: str, action: str = "", data: Journal | None = None) -> Journal:
    base = publisher_url()
    try:
        parts = urlsplit(base)
        if (parts.scheme not in {"http", "https"} or not parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.path or parts.query or parts.fragment):
            raise ValueError("Invalid publisher URL")
        with httpx2.stream(
            "POST" if data is not None else "GET",
            base + "/internal/publication/" + SITES[site] + action, json=data,
            timeout=30, follow_redirects=False, trust_env=False,
        ) as response:
            if response.status_code in {400, 409, 422}:
                raise Rejected()
            response.raise_for_status()
            content = bytearray()
            for chunk in response.iter_bytes():
                if len(content) + len(chunk) > 16 * 1024 * 1024:
                    raise ValueError("Snapshot response too large")
                content.extend(chunk)
        result = loads(content)
        if not isinstance(result, dict) or result.get("id") != SITES[site]:
            raise ValueError("Snapshot site mismatch")
        version = result.get("version")
        if not isinstance(version, str) or not re.fullmatch(r"v[1-9][0-9]{0,15}", version):
            raise ValueError("Snapshot version mismatch")
        return result
    except (ValueError, httpx2.HTTPError) as failure:
        raise error(503, "cms_publisher", "Сервис публикации временно недоступен.") from failure


def version_of(snapshot: Journal) -> str:
    return str(snapshot["version"])


def contents(snapshot: Journal) -> Values:
    return initial(snapshot) | catalog_defaults(snapshot)


def entry(row: CmsPublication, active: str) -> Entry:
    return Entry(
        version=row.version, sections=row.sections, publishedAt=row.published_at,
        publishedBy=row.author, current=row.version == active,
        summary=f"Разделов: {len(row.sections)}" if row.sections else "Исходная версия",
    )


def audit(
    db: Session, site: str, action: str, now: datetime, actor: int | None,
    author: str | None, *, operation: UUID | None = None, data: Journal | None = None,
) -> None:
    db.add(CmsPublicationAudit(
        id=uuid4(), site_id=site, publication_id=operation, action=action, actor=actor,
        author=author, created_at=now, data=data or {},
    ))


def prune_audit(db: Session, site: str, now: datetime) -> None:
    db.execute(delete(CmsPublicationAudit).where(
        CmsPublicationAudit.site_id == site, CmsPublicationAudit.created_at < now - timedelta(days=180),
    ))


def changes_between(before: Values, after: Values, keys: list[str]) -> list[Change]:
    changes = []
    for key in keys:
        if key not in before or key not in after:
            continue
        previous = before[key]
        current = after[key]
        if (field := (PHOTO_FIELDS | PDF_FIELDS).get(key)) and field in previous and field not in current:
            current = current | {field: previous[field]}
        if previous != current:
            changes.append(Change(section=key, before=previous, after=current))
    return changes


def current_baseline(db: Session, site: str, active: Journal, now: datetime) -> None:
    version = version_of(active)
    recent = db.scalar(select(CmsPublication).where(
        CmsPublication.site_id == site, CmsPublication.state == "committed",
    ).order_by(CmsPublication.published_at.desc().nulls_last()).limit(1))
    if recent is not None:
        if recent.version != version or recent.snapshot != active:
            raise error(409, "cms_publication_diverged", "Активная версия требует сверки.")
        return
    db.add(CmsPublication(
        id=uuid4(), site_id=site, version=version, base_version=version, state="committed",
        snapshot=active, revisions={}, sections=[], changes=[], expires_at=now,
    ))


def check_revisions(rows: list[CmsSection], revisions: dict[str, int]) -> None:
    if {row.key: row.revision for row in rows} != revisions or set(revisions) != KEYS:
        raise error(409, "cms_publication_stale", "Черновик изменился. Повторите сравнение.")


def pending(db: Session, site: str) -> CmsPublication | None:
    return db.scalar(select(CmsPublication).where(
        CmsPublication.site_id == site, CmsPublication.state.in_(IN_PROGRESS),
    ).limit(1))


def latest_snapshot(db: Session, site: str, version: str) -> CmsPublication:
    row = db.scalar(select(CmsPublication).where(
        CmsPublication.site_id == site, CmsPublication.version == version,
        CmsPublication.state == "committed", CmsPublication.snapshot.is_not(None),
    ))
    if row is None or row.snapshot is None:
        raise error(404, "cms_missing", "Версия не найдена.")
    return row


def trim_history(db: Session, site: str) -> None:
    stale = db.scalars(select(CmsPublication).where(
        CmsPublication.site_id == site, CmsPublication.state == "committed",
        CmsPublication.snapshot.is_not(None),
    ).order_by(CmsPublication.published_at.desc().nulls_last()).offset(30)).all()
    for item in stale:
        item.snapshot = None
        item.changes = []
        item.revisions = {}


def finish(site: str, plan_id: UUID) -> Entry:
    """Hold the venue lock until a durable writer receipt and the DB commit."""
    result: Entry | None = None
    failure: str | None = None
    with Session(engine) as db, db.begin():
        site_record(db, site, lock=True)
        row = db.get(CmsPublication, plan_id)
        if row is None or row.site_id != site:
            raise error(404, "cms_missing", "План публикации не найден.")
        if row.state == "committed":
            current = db.scalar(select(CmsPublication.version).where(
                CmsPublication.site_id == site, CmsPublication.state == "committed",
            ).order_by(CmsPublication.published_at.desc().nulls_last()).limit(1))
            return entry(row, current or row.version)
        if row.state != "prepared" or row.snapshot is None:
            raise error(409, "cms_publication_review", "Публикация требует повторной проверки.")
        now = db_now(db)
        active = writer(site)
        if version_of(active) not in {row.base_version, row.version}:
            row.state = "blocked"
            failure = "blocked"
        else:
            try:
                receipt = writer(site, "/activate", {"baseVersion": row.base_version, "snapshot": row.snapshot})
            except Rejected:
                active = writer(site)
                if version_of(active) == row.base_version:
                    row.state = "failed"
                    failure = "failed"
                else:
                    # An interrupted activation still needs a durable receipt.
                    raise error(503, "cms_publisher", "Активация пока не подтверждена.")
            else:
                if receipt != row.snapshot:
                    raise error(503, "cms_publisher", "Активация пока не подтверждена.")
                row.state = "committed"
                row.published_at = now
                db.flush()
                trim_history(db, site)
                result = entry(row, row.version)
        audit(db, site, failure or "committed", now, row.actor, row.author, operation=row.id)
    if result is None:
        raise error(409, "cms_publication_review", "Публикация не подтверждена. Проверьте текущую версию.")
    return result


@router.get("/sites/{site}/publications")
def publications(site: str, request: Request, response: Response) -> History:
    no_store(response)
    with Session(engine) as db, db.begin():
        _, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        active = writer(site)
        if pending(db, site) is None:
            current_baseline(db, site, active, now)
            db.flush()
        saved = contents(active)
        drafts = {row.key: section_data(row) for row in existing(db, site)}
        history = db.scalars(select(CmsPublication).where(
            CmsPublication.site_id == site, CmsPublication.state == "committed",
        ).order_by(CmsPublication.published_at.desc().nulls_last()).limit(30))
        backups = db.scalars(select(CmsPublicationAudit).where(
            CmsPublicationAudit.site_id == site, CmsPublicationAudit.action == "restored",
            CmsPublicationAudit.created_at >= now - timedelta(days=180),
        ).order_by(CmsPublicationAudit.created_at.desc()).limit(30))
        published_entries = {}
        for key in ("promos", "events"):
            values = saved[key]["entries"]
            assert isinstance(values, str)
            published_entries[key] = [item.id for item in parse_entries(key, values)]
        return History(
            publishedEntries=published_entries,
            domain=DOMAINS[site], version=version_of(active), changed=[c.section for c in changes_between(saved, drafts, sorted(KEYS))],
            history=[entry(row, version_of(active)) for row in history],
            backups=[Backup(id=f"draft-{row.id}", savedAt=row.created_at, savedBy=row.author)
                     for row in backups],
        )


@router.post("/sites/{site}/publish-plans", status_code=201)
def create_plan(site: str, request: Request, response: Response, body: PublishRequest) -> Plan:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        if pending(db, site):
            raise error(409, "cms_publication_pending", "Предыдущая публикация ещё сверяется.")
        rows = existing(db, site)
        check_revisions(rows, body.revisions)
        if len(set(body.sections)) != len(body.sections) or not set(body.sections) <= KEYS:
            raise error(422, "cms_publication_selection", "Выберите разделы сайта.")
        active = writer(site)
        current_baseline(db, site, active, now)
        drafts = {row.key: section_data(row) for row in rows}
        db.execute(delete(CmsPublication).where(
            CmsPublication.site_id == site, CmsPublication.state == "ready", CmsPublication.expires_at <= now,
        ))
        before = contents(active)
        changed = changes_between(before, drafts, body.sections)
        if not changed:
            raise error(409, "cms_publication_empty", "В выбранных разделах нет изменений.")
        keys = [item.section for item in changed]
        try:
            candidate = writer(site, "/plan", {"published": active, "draft": {key: drafts[key] for key in keys}})
        except Rejected as failure:
            raise error(422, "cms_publication_invalid", "Снимок или один из ресурсов не прошли проверку.") from failure
        actual = changes_between(before, contents(candidate), keys)
        if not actual:
            raise error(409, "cms_publication_empty", "В выбранных разделах нет изменений.")
        versions = db.scalars(select(CmsPublication.version).where(CmsPublication.site_id == site))
        generation = max(int(version_of(active)[1:]), *(int(v[1:]) for v in versions), int(now.timestamp() * 1000))
        candidate["version"] = version = f"v{generation + 1}"
        row = CmsPublication(
            id=uuid4(), site_id=site, actor=actor.telegram_id,
            author=actor.display_name or actor.username or "Администратор",
            version=version, base_version=version_of(active), state="ready", snapshot=candidate,
            revisions=body.revisions, sections=[item.section for item in actual],
            changes=[item.model_dump(mode="json") for item in actual], expires_at=now + timedelta(minutes=10),
        )
        db.add(row)
        return Plan(id=row.id, version=version, sections=row.sections, changes=actual)


@router.post("/sites/{site}/publish-plans/{plan_id}/publish")
def publish_plan(
    site: str, plan_id: UUID, request: Request, response: Response,
    request_id: Annotated[UUID, Header(alias="Idempotency-Key")],
) -> Entry:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        row = db.get(CmsPublication, plan_id)
        if row is None or row.site_id != site or row.actor != actor.telegram_id:
            raise error(404, "cms_missing", "План публикации не найден.")
        if row.request_id is not None and row.request_id != request_id:
            raise error(409, "cms_idempotency", "План уже использован.")
        if row.state == "ready":
            if row.expires_at <= now or pending(db, site):
                raise error(409, "cms_publication_stale", "План истёк или сайт уже публикуется.")
            check_revisions(existing(db, site), row.revisions)
            if version_of(writer(site)) != row.base_version:
                raise error(409, "cms_publication_stale", "Публичная версия изменилась.")
            if db.scalar(select(CmsPublication.id).where(
                CmsPublication.site_id == site, CmsPublication.request_id == request_id,
            )):
                raise error(409, "cms_idempotency", "Ключ публикации уже использован.")
            row.state = "prepared"
            row.request_id = request_id
            row.revisions = {}
            prune_audit(db, site, now)
            audit(db, site, "attempt", now, row.actor, row.author, operation=row.id)
    return finish(site, plan_id)


@router.get("/sites/{site}/publications/{version}/compare")
def compare(site: str, version: str, request: Request, response: Response) -> Comparison:
    no_store(response)
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)
        active = writer(site)
        historic = latest_snapshot(db, site, version)
        assert historic.snapshot is not None
        changes = changes_between(contents(active), contents(historic.snapshot), sorted(KEYS))
        return Comparison(version=version, sections=[c.section for c in changes], changes=changes)


@router.post("/sites/{site}/publications/{version}/preview", status_code=201)
def historic_preview(site: str, version: str, request: Request, response: Response) -> Preview:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, session, now = admin(db, request, lock=True)
        site_record(db, site)
        row = latest_snapshot(db, site, version)
        assert row.snapshot is not None
        db.execute(delete(CmsPreview).where(CmsPreview.staff_id == actor.telegram_id, CmsPreview.expires_at <= now))
        previews = db.scalars(select(CmsPreview.id).where(
            CmsPreview.staff_id == actor.telegram_id, CmsPreview.site_id == site,
        ).limit(12)).all()
        if len(previews) >= 12:
            raise error(429, "cms_preview_limit", "Слишком много предпросмотров. Повторите позже.")
        id_, expires = uuid4(), now + timedelta(minutes=10)
        db.add(CmsPreview(
            id=id_, site_id=site, staff_id=actor.telegram_id, session_id=session.id,
            expires_at=expires, snapshot={"published": row.snapshot, "draft": contents(row.snapshot)},
        ))
        return Preview(id=id_, expiresAt=expires)


@router.post("/sites/{site}/publications/{version}/restore")
def restore(
    site: str, version: str, request: Request, response: Response, body: PreviewRequest,
) -> list[Section]:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        rows = existing(db, site)
        check_revisions(rows, body.revisions)
        if version.startswith("draft-"):
            try:
                id_ = UUID(version[6:])
            except ValueError as failure:
                raise error(404, "cms_missing", "Копия черновика не найдена.") from failure
            backup = db.get(CmsPublicationAudit, id_)
            if (backup is None or backup.site_id != site or backup.action != "restored"
                    or backup.created_at < now - timedelta(days=180)):
                raise error(404, "cms_missing", "Копия черновика не найдена.")
            target = {row.key: backup.data.get(row.key, section_data(row)) for row in rows}
        else:
            historic = latest_snapshot(db, site, version)
            assert historic.snapshot is not None
            target = dict(contents(historic.snapshot))
        previous = {row.key: section_data(row) for row in rows}
        if target != previous:
            prune_audit(db, site, now)
            audit(db, site, "restored", now, actor.telegram_id,
                  actor.display_name or actor.username or "Администратор", data=dict(previous))
            for row in rows:
                data = Section.model_validate({
                    "key": row.key, "data": target[row.key], "revision": 0, "updatedAt": None, "updatedBy": None,
                }).data
                if data == previous[row.key]:
                    continue
                row.data = dict(checked(row.key, data, all_fields=True, site=site))
                row.revision += 1
                row.updated_by = actor.telegram_id
                row.updated_at = now
                db.add(CmsSectionRevision(
                    site_id=site, key=row.key, revision=row.revision, data=row.data,
                    actor=actor.telegram_id, saved_at=now,
                ))
        return [view(db, row) for row in rows]


def reconcile_pending() -> None:
    with Session(engine) as db:
        queue = list(db.execute(select(CmsPublication.site_id, CmsPublication.id)
                                .where(CmsPublication.state == "prepared")))
    for site, plan in queue:
        try:
            finish(site, plan)
        except (HTTPException, SQLAlchemyError):
            log.warning("CMS pending publication could not be reconciled")


async def reconcile_loop() -> None:
    from app.cms_chooser import reconcile_pending as reconcile_chooser
    while True:
        try:
            await run_in_threadpool(reconcile_pending)
            await run_in_threadpool(reconcile_chooser)
        except (HTTPException, SQLAlchemyError):
            log.warning("CMS publication reconciliation unavailable")
        await asyncio.sleep(15)


@asynccontextmanager
async def publication_lifespan(_app: FastAPI) -> AsyncIterator[None]:
    task = asyncio.create_task(reconcile_loop()) if publisher_url() else None
    try:
        yield
    finally:
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
