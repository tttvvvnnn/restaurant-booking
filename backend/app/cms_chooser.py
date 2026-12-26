"""Desktop administration of the common chooser scope."""
from datetime import datetime
from urllib.parse import urlsplit

import httpx2
from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import BigInteger, DateTime, String
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.cms import admin, error, no_store, site_record
from app.cms_publications import publisher_url
from app.db import Base, engine

router = APIRouter(prefix="/api/v1/cms/chooser", tags=["CMS chooser"])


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


@router.post("/publish")
def publish_chooser(body: DraftUpdate, request: Request, response: Response) -> dict[str, object]:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, now = access(db, request, lock=True)
        row = draft_row(db, lock=True)
        if row.revision != body.revision or row.snapshot != body.snapshot:
            raise error(409, "chooser_conflict", "Сохраните актуальный черновик перед публикацией.")
        state = publisher()
        current = state.get("snapshot")
        if not isinstance(current, dict) or not isinstance(current.get("version"), str):
            raise error(503, "chooser_unavailable", "Опубликованная версия недоступна.")
        version = current["version"]
        current_content = {key: value for key, value in current.items() if key != "version"}
        draft_content = {key: value for key, value in row.snapshot.items() if key != "version"}
        if state.get("persisted") and current_content == draft_content:
            return current
        receipt = publisher("/activate", {
            "baseVersion": version if state.get("persisted") else None,
            "snapshot": row.snapshot | {"version": f"v{int(version[1:]) + 1}"},
        })
        db.add(ChooserAudit(actor=actor, occurred_at=now, action="published",
                            version=str(receipt["version"]), revision=row.revision))
        return receipt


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
