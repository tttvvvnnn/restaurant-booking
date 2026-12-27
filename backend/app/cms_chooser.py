"""Desktop administration of the common chooser scope."""
import logging
import re
from datetime import datetime
from urllib.parse import urlsplit

import httpx2
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import BigInteger, DateTime, String, select
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.access import db_now
from app.cms import ASSETS, MEDIA, PREVIEW_HEADERS, admin, error, no_store, renderer, site_record
from app.cms_publications import publisher_url
from app.db import Base, engine

router = APIRouter(prefix="/api/v1/cms/chooser", tags=["CMS chooser"])
log = logging.getLogger(__name__)
VERSION = re.compile(r"v[1-9][0-9]{0,15}")


class ChooserDraft(Base):
    __tablename__ = "cms_chooser_draft"
    id: Mapped[int] = mapped_column(primary_key=True)
    revision: Mapped[int] = mapped_column(BigInteger)
    snapshot: Mapped[dict[str, object]] = mapped_column(JSONB)


class ChooserAudit(Base):
    __tablename__ = "cms_chooser_audit"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    actor: Mapped[int] = mapped_column(BigInteger)
    action: Mapped[str] = mapped_column(String(24))
    version: Mapped[str] = mapped_column(String(17))
    revision: Mapped[int] = mapped_column(BigInteger)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ChooserPublication(Base):
    __tablename__ = "cms_chooser_publication"
    revision: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    actor: Mapped[int] = mapped_column(BigInteger)
    base_version: Mapped[str | None] = mapped_column(String(17))
    candidate: Mapped[dict[str, object]] = mapped_column(JSONB)
    baseline: Mapped[dict[str, object] | None] = mapped_column(JSONB(none_as_null=True))
    state: Mapped[str] = mapped_column(String(16))


class Draft(BaseModel):
    revision: int
    snapshot: dict[str, object]


class DraftUpdate(Draft):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0, le=2**53 - 1)


def access(db: Session, request: Request, *, lock: bool = False) -> tuple[int, datetime]:
    actor, _, now = admin(db, request, lock=lock)
    site_record(db, "beer-bar")
    site_record(db, "restaurant")
    return actor.telegram_id, now


def publisher(action: str = "", data: dict[str, object] | None = None) -> dict[str, object]:
    base = publisher_url()
    try:
        parts = urlsplit(base)
        if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.username is not None
                or parts.password is not None or parts.path or parts.query or parts.fragment):
            raise ValueError("Invalid publisher URL")
        reply = httpx2.request(
            "POST" if data is not None else "GET",
            base + "/internal/publication/chooser" + action,
            json=data, timeout=30, follow_redirects=False, trust_env=False,
        )
        if reply.status_code in {409, 422}:
            raise error(reply.status_code, "chooser_rejected", "Издатель отклонил изменения страницы.")
        reply.raise_for_status()
        result = reply.json()
        if not isinstance(result, dict):
            raise TypeError("Invalid chooser response")
        return result
    except (TypeError, ValueError, httpx2.HTTPError) as failure:
        raise error(503, "chooser_unavailable", "Издатель страницы выбора недоступен.") from failure


def draft_row(db: Session, *, lock: bool = False) -> ChooserDraft:
    row = db.get(ChooserDraft, 1, with_for_update=lock)
    if row is not None:
        return row
    state = publisher()
    snapshot = state.get("snapshot")
    if not isinstance(snapshot, dict) or snapshot.get("id") != "chooser":
        raise error(503, "chooser_unavailable", "Исходная страница недоступна.")
    db.execute(insert(ChooserDraft).values(id=1, revision=0, snapshot=snapshot)
               .on_conflict_do_nothing(index_elements=["id"]))
    row = db.get(ChooserDraft, 1, with_for_update=lock)
    assert row is not None
    return row


@router.get("/draft")
def get_draft(request: Request, response: Response) -> Draft:
    no_store(response)
    with Session(engine) as db, db.begin():
        access(db, request)
        row = draft_row(db)
        return Draft(revision=row.revision, snapshot=row.snapshot)


@router.patch("/draft")
def save_draft(body: DraftUpdate, request: Request, response: Response) -> Draft:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, now = access(db, request, lock=True)
        row = draft_row(db, lock=True)
        if row.revision != body.revision and row.snapshot != body.snapshot:
            raise error(409, "chooser_conflict", "Черновик был изменён.",
                        current=Draft(revision=row.revision, snapshot=row.snapshot).model_dump())
        if row.snapshot != body.snapshot:
            validated = publisher("/validate", {"snapshot": body.snapshot})
            row.snapshot = validated
            row.revision += 1
            db.add(ChooserAudit(actor=actor, occurred_at=now, action="saved",
                                version=str(row.snapshot["version"]), revision=row.revision))
        return Draft(revision=row.revision, snapshot=row.snapshot)


@router.get("/publication")
def publication(request: Request, response: Response) -> dict[str, object]:
    no_store(response)
    with Session(engine) as db:
        access(db, request)
    return publisher()


def active_publication() -> tuple[dict[str, object], str | None]:
    state = publisher()
    current = state.get("snapshot")
    version = current.get("version") if isinstance(current, dict) else None
    if (not isinstance(current, dict) or current.get("id") != "chooser"
            or not isinstance(version, str) or not VERSION.fullmatch(version)
            or not isinstance(state.get("persisted"), bool)):
        raise error(503, "chooser_unavailable", "Опубликованная версия недоступна.")
    return current, version if state["persisted"] else None


def finish_publication(revision: int) -> dict[str, object]:
    """Reissue the same activation until the writer confirms durable publication."""
    with Session(engine) as db, db.begin():
        draft_row(db, lock=True)
        operation = db.get(ChooserPublication, revision)
        if operation is None:
            raise error(404, "chooser_missing", "Операция публикации не найдена.")
        candidate = operation.candidate
        if operation.state == "committed":
            return candidate

        current, active_version = active_publication()
        if active_version != operation.base_version and current != candidate:
            raise error(409, "chooser_publication_conflict", "Издатель вернул другую активную версию.")
        receipt = publisher("/activate", {
            "baseVersion": operation.base_version, "snapshot": candidate, "baseline": operation.baseline,
        })
        if receipt != candidate:
            raise error(503, "chooser_unconfirmed", "Активация пока не подтверждена.")
        operation.state = "committed"
        db.add(ChooserAudit(actor=operation.actor, occurred_at=db_now(db), action="published",
                            version=str(candidate["version"]), revision=revision))
    return candidate


def reconcile_pending() -> None:
    with Session(engine) as db:
        revisions = list(db.scalars(select(ChooserPublication.revision)
                                    .where(ChooserPublication.state == "prepared")))
    for revision in revisions:
        try:
            finish_publication(revision)
        except (HTTPException, SQLAlchemyError):
            log.warning("Chooser publication revision %s is awaiting reconciliation", revision)


@router.post("/publish")
def publish_chooser(body: DraftUpdate, request: Request, response: Response) -> dict[str, object]:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, _ = access(db, request, lock=True)
        row = draft_row(db, lock=True)
        operation = db.get(ChooserPublication, body.revision)
        if operation:
            if operation.candidate != body.snapshot | {"version": operation.candidate["version"]}:
                raise error(409, "chooser_conflict", "Запрос отличается от подготовленной публикации.")
        else:
            if row.revision != body.revision or row.snapshot != body.snapshot:
                raise error(409, "chooser_conflict", "Сохраните актуальный черновик перед публикацией.")
            pending = db.scalar(select(ChooserPublication.revision)
                                .where(ChooserPublication.state == "prepared").limit(1))
            if pending is not None:
                raise error(409, "chooser_unconfirmed", "Предыдущая публикация ещё не подтверждена.")
            current, base_version = active_publication()
            if base_version and current == row.snapshot | {"version": base_version}:
                return current
            version = int(str(current["version"])[1:]) + 1
            candidate = row.snapshot | {"version": f"v{version}"}
            if publisher("/plan", {"snapshot": candidate}) != candidate:
                raise error(503, "chooser_unconfirmed", "Издатель изменил подготовленную версию.")
            db.add(ChooserPublication(revision=row.revision, actor=actor, base_version=base_version,
                                      candidate=candidate, baseline=current if base_version is None else None,
                                      state="prepared"))
    return finish_publication(body.revision)

class RestoreChooser(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0, le=2**53 - 1)
    version: str = Field(pattern=r"^v[1-9][0-9]{0,15}$")


@router.post("/restore")
def restore_chooser(body: RestoreChooser, request: Request, response: Response) -> Draft:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, now = access(db, request, lock=True)
        row = draft_row(db, lock=True)
        if row.revision != body.revision:
            raise error(409, "chooser_conflict", "Сохраните актуальный черновик перед восстановлением.")
        state = publisher()
        history = state.get("history")
        entries = history if isinstance(history, list) else []
        snapshot = next((entry for entry in entries
                         if isinstance(entry, dict) and entry.get("version") == body.version), None)
        if snapshot is None:
            raise error(404, "chooser_missing", "Версия не найдена.")
        row.snapshot = snapshot
        row.revision += 1
        db.add(ChooserAudit(actor=actor, occurred_at=now, action="restored",
                            version=body.version, revision=row.revision))
        return Draft(revision=row.revision, snapshot=row.snapshot)


def preview_snapshot(revision: int, request: Request) -> dict[str, object]:
    with Session(engine) as db:
        access(db, request)
        row = db.get(ChooserDraft, 1)
        if row is None or row.revision != revision:
            raise error(409, "chooser_preview_stale", "Черновик изменился. Откройте предпросмотр снова.")
        return row.snapshot


@router.get("/preview/{revision}", response_class=Response)
def preview_html(revision: int, request: Request) -> Response:
    draft = preview_snapshot(revision, request)
    prefix = f"/api/v1/cms/chooser/preview/{revision}"
    html = renderer("/internal/render/chooser/home", payload={"draft": draft, "prefix": prefix})
    return Response(html, media_type="text/html", headers=PREVIEW_HEADERS)


@router.get("/preview/{revision}/assets/{name}", response_class=Response)
def preview_css(revision: int, name: str, request: Request) -> Response:
    preview_snapshot(revision, request)
    if name not in ASSETS:
        raise error(404, "chooser_missing", "Файл не найден.")
    prefix = "/assets/" if name == "fonts.css" or name.endswith(".font") else "/"
    return Response(renderer(prefix + name), media_type=ASSETS[name], headers=PREVIEW_HEADERS)


@router.get("/preview/{revision}/assets/{scope}/{name}", response_class=Response)
def preview_image(
    revision: int, scope: str, name: str, request: Request,
) -> Response:
    snapshot = preview_snapshot(revision, request)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,105}\.(webp|png)", name):
        raise error(404, "chooser_missing", "Файл не найден.")
    if scope == "chooser":
        from json import dumps

        from app.cms_media import read_asset

        asset = name.removesuffix(".webp").split("-")[0]
        if re.fullmatch(r"[a-f0-9]{64}", asset) and asset in dumps(snapshot):
            return read_asset(scope, asset, "image", PREVIEW_HEADERS)
    elif scope in ("bar", "italia"):
        cards = snapshot.get("cards")
        for card in cards if isinstance(cards, list) else []:
            if card["id"] == scope and (
                name == card["logo"] or not card.get("heroScope") and any(
                    name == card["hero"] + suffix + ".webp" for suffix in ("", "-160", "-480", "-960")
                )
            ):
                body = renderer(f"/internal/chooser-media/{scope}/{name}", max_bytes=16_000_000)
                return Response(body, media_type=MEDIA[name.rsplit(".", 1)[-1]], headers=PREVIEW_HEADERS)
    raise error(404, "chooser_missing", "Файл не найден.")
