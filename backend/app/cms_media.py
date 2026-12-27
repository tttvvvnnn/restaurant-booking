"""Authenticated relay to the publisher's private media library."""

from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx2
from fastapi import APIRouter, Path, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Text, cast, select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.cms import SITES, admin, error, no_store, site_record
from app.cms_chooser import ChooserAudit, ChooserDraft, ChooserPublication, draft_row
from app.cms_models import CmsPreview, CmsSection, CmsSectionRevision
from app.cms_publication_models import CmsPublication, CmsPublicationAudit
from app.cms_publications import audit, publisher_url
from app.db import engine

router = APIRouter(prefix="/api/v1/cms", tags=["CMS"])
MEDIA_SCOPES = SITES | {"chooser": "chooser"}
MAX_FILE = 20 * 1024 * 1024
MAX_REPLY = 4 * 1024 * 1024


def authorize(site: str, request: Request) -> None:
    with Session(engine) as db:
        admin(db, request)
        authorize_site(db, site)


def authorize_site(db: Session, site: str) -> None:
    if site == "chooser":
        site_record(db, "beer-bar")
        site_record(db, "restaurant")
    else:
        site_record(db, site)


async def file_body(request: Request) -> AsyncIterator[bytes]:
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_FILE:
            raise error(413, "cms_media_size", "Файл слишком большой.")
        yield chunk


@router.get("/sites/{site}/media")
@router.post("/sites/{site}/media", status_code=201)
async def media(site: str, request: Request, response: Response) -> Response:
    no_store(response)
    await run_in_threadpool(authorize, site, request)
    upload = request.method == "POST"
    headers = {"Accept": "application/json"}
    if upload:
        name = request.headers.get("x-file-name", "")
        if not name or len(name) > 3072:
            raise error(422, "cms_media_name", "Укажите имя файла.")
        headers.update({"X-File-Name": name, "Content-Type": "application/octet-stream"})
    try:
        base = publisher_url()
        parts = urlsplit(base)
        if (parts.scheme not in {"http", "https"} or not parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.path or parts.query or parts.fragment):
            raise ValueError("Invalid publisher URL")
        async with (
            httpx2.AsyncClient(timeout=30, follow_redirects=False, trust_env=False) as client,
            client.stream(
                request.method, f"{base}/internal/media/{MEDIA_SCOPES[site]}",
                headers=headers, content=file_body(request) if upload else None,
            ) as upstream,
        ):
                if upstream.status_code in {413, 422, 429}:
                    raise error(upstream.status_code, "cms_media_upload", "Не удалось принять файл.")
                upstream.raise_for_status()
                result = bytearray()
                async for chunk in upstream.aiter_bytes():
                    if len(result) + len(chunk) > MAX_REPLY:
                        raise ValueError("Media response exceeds limit")
                    result.extend(chunk)
                return Response(bytes(result), status_code=upstream.status_code,
                                media_type="application/json", headers=dict(response.headers))
    except (ValueError, httpx2.HTTPError) as failure:
        raise error(503, "cms_media_unavailable", "Медиатека временно недоступна.") from failure


@router.get("/sites/{site}/media/{asset_id}/usage")
def media_usage(
    site: str, asset_id: Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")],
    request: Request, response: Response,
) -> list[str]:
    no_store(response)
    with Session(engine) as db:
        _, _, now = admin(db, request)
        authorize_site(db, site)
        return usage(db, site, asset_id, now)

@router.get("/sites/{site}/media/{asset_id}/document", response_class=Response)
def document(
    site: str, asset_id: Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")], request: Request,
) -> Response:
    authorize(site, request)
    if asset_id not in media_ids(site, "pdf"):
        raise error(404, "cms_missing", "Документ не найден.")
    result = read_asset(site, asset_id, "original")
    result.headers["Content-Type"] = "application/pdf"
    result.headers["Content-Disposition"] = "inline"
    result.headers["Content-Security-Policy"] = "sandbox; default-src 'none'"
    return result

@router.get("/sites/{site}/media/{asset_id}/{variant}", response_class=Response)
def asset(
    site: str, asset_id: Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")],
    variant: Literal["thumb", "image", "original"], request: Request,
) -> Response:
    authorize(site, request)
    return read_asset(site, asset_id, variant)


def read_asset(
    site: str, asset_id: str, variant: str, extra_headers: dict[str, str] | None = None,
) -> Response:
    base = publisher_url()
    if not base:
        raise error(503, "cms_media_unavailable", "Медиатека временно недоступна.")
    try:
        with httpx2.stream(
            "GET", f"{base}/internal/media/{MEDIA_SCOPES[site]}/{asset_id}/{variant}",
            timeout=30, follow_redirects=False, trust_env=False,
        ) as upstream:
            if upstream.status_code == 404:
                raise error(404, "cms_missing", "Файл не найден.")
            upstream.raise_for_status()
            result = bytearray()
            for chunk in upstream.iter_bytes():
                if len(result) + len(chunk) > MAX_FILE:
                    raise ValueError("Media response exceeds limit")
                result.extend(chunk)
        headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
                   **(extra_headers or {})}
        if variant == "original":
            headers["Content-Disposition"] = f'attachment; filename="{asset_id}"'
        return Response(bytes(result), headers=headers,
                        media_type="application/octet-stream" if variant == "original" else "image/webp")
    except (ValueError, httpx2.HTTPError) as failure:
        raise error(503, "cms_media_unavailable", "Медиатека временно недоступна.") from failure


def image_ids(site: str) -> set[str]:
    return media_ids(site, "image")


def media_ids(site: str, kind: str) -> set[str]:
    base = publisher_url()
    if not base:
        return set()
    try:
        with httpx2.stream(
            "GET", f"{base}/internal/media/{MEDIA_SCOPES[site]}",
            timeout=10, follow_redirects=False, trust_env=False,
        ) as upstream:
            upstream.raise_for_status()
            result = bytearray()
            for chunk in upstream.iter_bytes():
                if len(result) + len(chunk) > MAX_REPLY:
                    raise ValueError("Media response exceeds limit")
                result.extend(chunk)
        from json import loads

        return {entry["id"] for entry in loads(result) if entry["kind"] == kind}
    except (ValueError, KeyError, TypeError, httpx2.HTTPError) as failure:
        raise error(503, "cms_media_unavailable", "Медиатека временно недоступна.") from failure


def usage(db: Session, site: str, asset_id: str, now: datetime) -> list[str]:
    references: list[str] = []
    if site == "chooser":
        draft = db.get(ChooserDraft, 1)
        if draft and asset_id in str(draft.snapshot):
            references.append("Черновик страницы выбора")
        pending = db.scalars(select(ChooserPublication.revision).where(
            ChooserPublication.state == "prepared",
            cast(ChooserPublication.candidate, Text).contains(asset_id),
        ))
        references.extend(f"Незавершённая публикация страницы выбора: {revision}" for revision in pending)
        return references
    for label, query in (
        ("Черновик", select(CmsSection.key).where(
            CmsSection.site_id == site, cast(CmsSection.data, Text).contains(asset_id))),
        ("Ревизия черновика", select(CmsSectionRevision.key).where(
            CmsSectionRevision.site_id == site,
            cast(CmsSectionRevision.data, Text).contains(asset_id))),
        ("Версия сайта", select(CmsPublication.version).where(
            CmsPublication.site_id == site, cast(CmsPublication.snapshot, Text).contains(asset_id))),
        ("Резервная копия черновика", select(CmsPublicationAudit.id).where(
            CmsPublicationAudit.site_id == site, CmsPublicationAudit.action == "restored",
            cast(CmsPublicationAudit.data, Text).contains(asset_id))),
        ("Предпросмотр", select(CmsPreview.id).where(
            CmsPreview.site_id == site, CmsPreview.expires_at > now,
            cast(CmsPreview.snapshot, Text).contains(asset_id))),
    ):
        references.extend(f"{label}: {reference}" for reference in db.execute(query).scalars())
    return list(dict.fromkeys(references))

@router.delete("/sites/{site}/media/{asset_id}", status_code=204)
def delete_media(
    site: str, asset_id: Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")], request: Request,
) -> Response:
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        if site == "chooser":
            authorize_site(db, site)
            chooser = draft_row(db, lock=True)
        else:
            site_record(db, site, lock=True)
        references = usage(db, site, asset_id, now)
        if references:
            raise error(409, "cms_media_in_use", references[0], references=references)
        base = publisher_url()
        try:
            if not base:
                raise ValueError("Missing publisher URL")
            upstream = httpx2.delete(
                f"{base}/internal/media/{MEDIA_SCOPES[site]}/{asset_id}",
                timeout=15, follow_redirects=False, trust_env=False,
            )
            if upstream.status_code == 409:
                version = upstream.json().get("reference", "")
                raise error(409, "cms_media_in_use", f"Опубликованная версия: {version}")
            upstream.raise_for_status()
        except (ValueError, httpx2.HTTPError) as failure:
            raise error(503, "cms_media_unavailable", "Не удалось удалить файл.") from failure
        if site == "chooser":
            db.add(ChooserAudit(actor=actor.telegram_id, occurred_at=now, action="media_deleted",
                                version=str(chooser.snapshot["version"]), revision=chooser.revision))
        else:
            audit(db, site, "media_deleted", now, actor.telegram_id,
                  actor.display_name or actor.username or "Администратор", data={"asset": asset_id})
    return Response(status_code=204, headers={"Cache-Control": "private, no-store"})


class MediaFocus(BaseModel):
    model_config = ConfigDict(extra="forbid")
    x: int = Field(ge=0, le=100)
    y: int = Field(ge=0, le=100)


class MediaMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=255)
    alt: str = Field(max_length=400)
    focus: MediaFocus | None = None


@router.patch("/sites/{site}/media/{asset_id}")
def edit_media(
    site: str, asset_id: Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")],
    body: MediaMetadata, request: Request,
) -> Response:
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        base = publisher_url()
        try:
            if not base:
                raise ValueError("Missing publisher URL")
            upstream = httpx2.patch(
                f"{base}/internal/media/{MEDIA_SCOPES[site]}/{asset_id}", json=body.model_dump(),
                timeout=15, follow_redirects=False, trust_env=False,
            )
            if upstream.status_code == 404:
                raise error(404, "cms_missing", "Файл не найден.")
            if upstream.status_code == 422:
                raise error(422, "cms_media_fields", "Проверьте название и альтернативный текст.")
            upstream.raise_for_status()
        except (ValueError, httpx2.HTTPError) as failure:
            raise error(503, "cms_media_unavailable", "Не удалось изменить файл.") from failure
        audit(db, site, "media_updated", now, actor.telegram_id,
              actor.display_name or actor.username or "Администратор", data={"asset": asset_id})
        return Response(upstream.content, media_type="application/json",
                        headers={"Cache-Control": "private, no-store"})
