import os
import re
from datetime import datetime, timedelta
from json import dumps, loads
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx2
from fastapi import APIRouter, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.access import desktop_actor
from app.auth_models import DesktopSession
from app.booking_models import VenueRecord
from app.cms_catalog import (
    CATALOGS,
    MenuCategories,
    categories_adapter,
    from_snapshot,
    image_keys,
    loses_items_with_category,
    validate_catalog,
)
from app.cms_content import CONTENT_KEYS, parse_entries
from app.cms_models import CmsPreview, CmsSave, CmsSection, CmsSectionRevision
from app.db import Staff, engine
from app.desktop_config import digest

router = APIRouter(prefix="/api/v1/cms", tags=["CMS"])
SITES = {"beer-bar": "bar", "restaurant": "italia"}
ORDER = ("about", "kitchen", "feature", "promos", "events", "gallery", "reserve", "contacts")
FLAGS = (*ORDER[:-1], "menu", "drinks")
FIELDS = {
    "hero": {"name": 160, "kind": 160, "intro": 2500, "heroAlt": 400},
    "about": {"story": 160, "text": 6000, "aboutAlt": 400},
    "feature": {"feature": 160, "detail": 6000},
    "menu": {"menuTitle": 160, "menuNote": 1000},
    "drinks": {"card": 160, "drinksNote": 1000},
    "contacts": {"address": 400, "phone": 50, "email": 254, "vk": 2048, "mapUrl": 2048},
    "structure": {},
    **{key: {} for key in CONTENT_KEYS},
}
PDF_FIELDS = {"menu": "pdf", "drinks": "drinksPdf"}
PHOTO_FIELDS = {"hero": "hero", "about": "aboutPhoto", "feature": "featurePhoto"}
CACHE_HEADERS = {"Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow"}
PREVIEW_HEADERS = {
    **CACHE_HEADERS,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; font-src 'self'; base-uri 'none'; "
        "frame-ancestors 'self'; form-action 'none'; sandbox allow-same-origin"
    ),
}
ASSETS = {
    "site.css": "text/css", "layout.css": "text/css", "fonts.css": "text/css",
    **{f"f{index}.font": "font/ttf" for index in range(4)},
}
MEDIA = {"webp": "image/webp", "png": "image/png", "pdf": "application/pdf"}

Value = str | bool | list[str] | MenuCategories
Page = Literal["home", "menu", "drinks"]


class Site(BaseModel):
    id: str
    name: str
    timezone: str


class Section(BaseModel):
    key: str
    revision: int
    data: dict[str, Value]
    updatedAt: datetime | None
    updatedBy: str | None


class WriteSection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    baseRevision: int = Field(ge=0, le=2**53 - 1)
    editSessionId: str = Field(pattern=r"^[a-f0-9-]{36}$")
    changes: dict[str, Value] = Field(min_length=1, max_length=12)


class PreviewRequest(BaseModel):
    revisions: dict[str, int]


class Preview(BaseModel):
    id: UUID
    expiresAt: datetime


def error(status: int, code: str, message: str, **extra: object) -> HTTPException:
    return HTTPException(status, {"code": code, "message": message, **extra},
                         headers=CACHE_HEADERS)


def admin(db: Session, request: Request, *,
          lock: bool = False) -> tuple[Staff, DesktopSession, datetime]:
    staff, session, _, now = desktop_actor(db, request, lock=lock)
    if staff.role != "admin":
        raise error(403, "cms_admin_required", "Действие доступно администратору.")
    return staff, session, now


def no_store(response: Response) -> None:
    response.headers.update(CACHE_HEADERS)


def site_record(db: Session, site: str, *, lock: bool = False) -> VenueRecord:
    if site not in SITES or (row := db.get(VenueRecord, site, with_for_update=lock)) is None:
        raise error(404, "cms_missing", "Сайт не найден.")
    return row


def valid_url(value: str) -> bool:
    try:
        parts = urlsplit(value)
        return bool(parts.scheme == "https" and parts.hostname and not parts.username
                    and parts.password is None and not any(c.isspace() for c in value))
    except ValueError:
        return False


def checked(
    key: str, data: dict[str, Value], *, all_fields: bool = False, site: str | None = None,
) -> dict[str, Value]:
    if key in CATALOGS:
        allowed = {"categories", "photos"} if all_fields else {"categories"}
        if data.keys() != allowed:
            raise error(422, "cms_fields", "Черновик меню содержит неизвестные или отсутствующие поля.")
        try:
            categories = categories_adapter.validate_python(data["categories"])
            if all_fields:
                photos = data["photos"]
                if not isinstance(photos, list) or not all(isinstance(photo, str) for photo in photos):
                    raise ValueError("Invalid media references")
                permitted = {photo for photo in photos if isinstance(photo, str)}
                requested = {item["photo"] for group in categories for item in group["items"] if "photo" in item}
                if site and requested - permitted:
                    from app.cms_media import image_ids

                    permitted.update(image_ids(site))
                validate_catalog(categories, list(permitted))
        except ValueError as failure:
            raise error(422, "cms_catalog", "Проверьте категории, позиции, варианты и изображения.") from failure
        return data
    if key in CONTENT_KEYS:
        value = data.get("entries")
        if data.keys() != {"entries"} or not isinstance(value, str):
            raise error(422, "cms_fields", "Проверьте поля раздела.")
        try:
            parse_entries(key, value)
        except ValueError as failure:
            raise error(422, "cms_entries", "Проверьте записи раздела и период показа.") from failure
        return {"entries": dumps(loads(value), ensure_ascii=False, sort_keys=True, separators=(",", ":"))}
    limits = FIELDS[key]
    allowed = set(limits)
    if key == "contacts":
        allowed.add("hours")
    if key == "structure":
        allowed.update((*FLAGS, "order"))
    optional = {field for field in (PHOTO_FIELDS.get(key), PDF_FIELDS.get(key)) if field}
    if data.keys() - (allowed | optional) or all_fields and allowed - data.keys():
        raise error(422, "cms_fields", "Черновик содержит неизвестные или отсутствующие поля.")
    for field, value in data.items():
        valid = isinstance(value, str) and len(value) <= limits.get(field, 0)
        if field == PDF_FIELDS.get(key):
            valid = isinstance(value, str) and (not value or bool(
                re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\.pdf", value)
            ))
        elif field in optional:
            valid = isinstance(value, str) and bool(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}", value))
        elif field in limits and isinstance(value, str):
            valid = valid and not any(ord(c) < 32 and c not in "\r\n\t" for c in value)
            if value and field in {"vk", "mapUrl"}:
                valid = valid and valid_url(value)
            if value and field == "email":
                valid = valid and bool(re.fullmatch(r"[^\s@:/?#]+@[^\s@:/?#]+\.[^\s@:/?#]+", value))
        elif field == "hours":
            valid = isinstance(value, list) and len(value) <= 14 and all(
                isinstance(line, str) and len(line) <= 160 and all(ord(c) >= 32 for c in line) for line in value
            )
        elif field == "order":
            valid = (isinstance(value, list) and len(value) == len(ORDER)
                     and all(isinstance(entry, str) for entry in value)
                     and {entry for entry in value if isinstance(entry, str)} == set(ORDER)
                     and value[-1] == "contacts")
        elif key == "structure" and field in FLAGS:
            valid = isinstance(value, bool)
        if not valid:
            raise error(422, "cms_field", "Проверьте значение поля.", field=field)
    return data


def renderer(path: str, *, payload: dict[str, object] | None = None,
             max_bytes: int = 2_500_000) -> bytes:
    root = os.getenv("CMS_PREVIEW_URL", "").rstrip("/")
    try:
        config = urlsplit(root)
        if (config.scheme not in {"http", "https"} or not config.hostname
                or config.username is not None or config.password is not None
                or config.path or config.query or config.fragment):
            raise ValueError("Invalid CMS_PREVIEW_URL")
        with httpx2.stream(
            "POST" if payload is not None else "GET", root + path, json=payload,
            timeout=10, follow_redirects=False, trust_env=False,
        ) as response:
            if response.status_code == 404:
                raise error(404, "cms_missing", "Страница или файл недоступны.")
            response.raise_for_status()
            content = bytearray()
            for chunk in response.iter_bytes():
                content.extend(chunk)
                if len(content) > max_bytes:
                    raise ValueError("CMS renderer response too large")
            return bytes(content)
    except (httpx2.HTTPError, ValueError) as failure:
        raise error(503, "cms_renderer", "Хранилище сайта временно недоступно.") from failure


def source(site: str) -> dict[str, object]:
    try:
        data = loads(renderer("/internal/snapshot/" + SITES[site]))
        if not isinstance(data, dict) or data.get("id") != SITES[site]:
            raise ValueError("Snapshot site mismatch")
        if not re.fullmatch(r"v[1-9][0-9]{0,15}", data.get("version", "")):
            raise ValueError("Invalid snapshot version")
        return data
    except (ValueError, TypeError) as failure:
        raise error(503, "cms_renderer", "Снимок сайта недоступен.") from failure


def initial(snapshot: dict[str, object]) -> dict[str, dict[str, Value]]:
    contacts = snapshot.get("contacts")
    modules = snapshot.get("modules")
    contacts = contacts if isinstance(contacts, dict) else {}
    modules = modules if isinstance(modules, dict) else {}
    old_order = snapshot.get("order")
    order = [k for k in old_order if k in ORDER[:-1]] if isinstance(old_order, list) else []
    values: dict[str, dict[str, Value]] = {
        key: {field: str((contacts if key == "contacts" else snapshot).get(field) or "")
              for field in limits}
        for key, limits in FIELDS.items()
    }
    for key, field in PDF_FIELDS.items():
        values[key][field] = str(snapshot.get(field) or "")
    for key, field in PHOTO_FIELDS.items():
        if isinstance(photo := snapshot.get(field), str):
            values[key][field] = photo
    values["menu"]["menuTitle"] = values["menu"]["menuTitle"] or "Меню кухни"
    values["menu"]["menuNote"] = (
        values["menu"]["menuNote"] or "Выдержки из опубликованного меню. Цены требуют сверки."
    )
    values["drinks"]["drinksNote"] = (
        values["drinks"]["drinksNote"] or "Демо · Названия, объёмы и цены приведены для примера."
    )
    values["contacts"]["hours"] = contacts.get("hours", [])
    values["structure"] = {key: key in order and modules.get(key) is not False for key in ORDER[:-1]}
    values["structure"]["menu"] = modules.get("menu") is not False
    values["structure"]["drinks"] = modules.get("drinks") is not False
    values["structure"]["order"] = order + [key for key in ORDER if key not in order]
    editorial = snapshot.get("contentDrafts")
    editorial = editorial if isinstance(editorial, dict) else {}
    news = snapshot.get("news")
    news = news if isinstance(news, dict) else {}
    for key in CONTENT_KEYS:
        published = snapshot.get("gallery", []) if key == "gallery" else news.get(key, [])
        values[key]["entries"] = dumps(editorial.get(key, published), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return values


def catalog_defaults(snapshot: dict[str, object]) -> dict[str, dict[str, Value]]:
    try:
        photos = image_keys(snapshot)
        catalogs = snapshot.get("catalogDrafts")
        editable = catalogs if isinstance(catalogs, dict) else {}
        return {key: {"categories": from_snapshot(editable.get(field, snapshot.get(field)), photos), "photos": photos}
                for key, field in CATALOGS.items()}
    except (ValueError, KeyError, TypeError, ArithmeticError) as failure:
        raise error(503, "cms_renderer", "Меню исходного сайта недоступно.") from failure


def section_data(row: CmsSection) -> dict[str, Value]:
    return {key: value for key, value in row.data.items()
            if isinstance(value, (str, bool, list))}


def view(db: Session, row: CmsSection) -> Section:
    staff = db.get(Staff, row.updated_by) if row.updated_by is not None else None
    name = None if staff is None else staff.display_name or staff.username or "Администратор"
    return Section(key=row.key, revision=row.revision, data=section_data(row),
                   updatedAt=row.updated_at, updatedBy=name)


def existing(db: Session, site: str) -> list[CmsSection]:
    return list(db.scalars(select(CmsSection).where(CmsSection.site_id == site)
                           .order_by(CmsSection.key)))


def row_for(db: Session, site: str, key: str, *, lock: bool = False) -> CmsSection:
    if (key not in FIELDS and key not in CATALOGS) or (row := db.get(CmsSection, (site, key), with_for_update=lock)) is None:
        raise error(404, "cms_missing", "Раздел не найден.")
    return row


@router.get("/sites")
def sites(request: Request, response: Response) -> list[Site]:
    no_store(response)
    with Session(engine) as db:
        admin(db, request)
        rows = db.scalars(select(VenueRecord).where(VenueRecord.id.in_(SITES))
                          .order_by(VenueRecord.id))
        return [Site(id=row.id, name=row.name, timezone=row.timezone) for row in rows]


@router.get("/sites/{site}/sections")
def sections(site: str, request: Request, response: Response) -> list[Section]:
    no_store(response)
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)
        return [view(db, row) for row in existing(db, site)]


@router.post("/sites/{site}/sections")
def initialize_sections(site: str, request: Request, response: Response) -> list[Section]:
    no_store(response)
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)
        rows = existing(db, site)
        if {row.key for row in rows} >= FIELDS.keys() | CATALOGS.keys():
            return [view(db, row) for row in rows]
    snapshot = source(site)
    defaults = initial(snapshot) | catalog_defaults(snapshot)
    # Materialize missing sections once, serialized by venue and without replacing existing drafts.
    with Session(engine) as db, db.begin():
        admin(db, request, lock=True)
        site_record(db, site, lock=True)
        rows = existing(db, site)
        found = {row.key for row in rows}
        added = [
            CmsSection(site_id=site, key=key, revision=0, data=dict(values))
            for key, values in defaults.items() if key not in found
        ]
        db.add_all(added)
        db.flush()
        db.add_all(CmsSectionRevision(site_id=site, key=row.key, revision=0, data=row.data)
                   for row in added)
        return [view(db, row) for row in sorted(rows + added, key=lambda row: row.key)]


@router.get("/sites/{site}/sections/{key}")
def section(site: str, key: str, request: Request, response: Response) -> Section:
    no_store(response)
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)
        return view(db, row_for(db, site, key))


@router.patch("/sites/{site}/sections/{key}")
def save(site: str, key: str, patch: WriteSection, request: Request, response: Response,
         request_id: Annotated[UUID, Header(alias="Idempotency-Key")]) -> Section:
    no_store(response)
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        current = row_for(db, site, key, lock=True)
        identity = (site, key, actor.telegram_id, request_id)
        payload_digest = digest(dumps(patch.model_dump(), sort_keys=True, separators=(",", ":")))
        db.execute(delete(CmsSave).where(CmsSave.site_id == site, CmsSave.key == key,
                                         CmsSave.expires_at <= now))
        if replay := db.get(CmsSave, identity):
            if replay.payload_digest != payload_digest:
                raise error(409, "cms_idempotency", "Ключ сохранения уже использован.")
            return Section.model_validate(replay.result)
        edits = checked(key, patch.changes)
        base = db.get(CmsSectionRevision, (site, key, patch.baseRevision))
        data = section_data(current)
        conflicts = [field for field, value in edits.items()
                     if base is None or base.data.get(field) != data.get(field) and value != data.get(field)]
        if conflicts:
            raise error(409, "cms_conflict", "Раздел изменился после загрузки.",
                        current=view(db, current).model_dump(mode="json"), fields=conflicts)
        merged = checked(key, data | edits, all_fields=True, site=site)
        if key in CATALOGS and loses_items_with_category(
            categories_adapter.validate_python(data["categories"]),
            categories_adapter.validate_python(merged["categories"]),
        ):
            raise error(422, "cms_catalog", "Перед удалением категории переместите её позиции.")
        if (pdf_field := PDF_FIELDS.get(key)) and pdf_field in edits:
            from app.cms_media import media_ids

            pdf = edits[pdf_field]
            if (isinstance(pdf, str) and pdf and pdf != data.get(pdf_field)
                    and pdf.removesuffix(".pdf") not in media_ids(site, "pdf")):
                raise error(422, "cms_pdf", "Выберите PDF этого заведения.")
        if key in PHOTO_FIELDS and (field := PHOTO_FIELDS[key]) in edits:
            from app.cms_media import image_ids

            if edits[field] != data.get(field) and edits[field] not in image_ids(site):
                raise error(422, "cms_photo", "Выберите фотографию этого заведения.")
        if key in CONTENT_KEYS:
            catalog = db.get(CmsSection, (site, "menuCatalog"))
            photos = catalog.data.get("photos") if catalog else None
            allowed = set(photos) if isinstance(photos, list) else set()
            old_entries, new_entries = data["entries"], merged["entries"]
            assert isinstance(old_entries, str) and isinstance(new_entries, str)
            previous = {entry.photo for entry in parse_entries(key, old_entries)}
            requested = {entry.photo for entry in parse_entries(key, new_entries) if entry.photo}
            unknown = requested - allowed - previous
            if unknown:
                from app.cms_media import image_ids

                if not unknown <= image_ids(site):
                    raise error(422, "cms_photo", "Выберите фотографию этого заведения.")
        if merged != data:
            current.data = dict(merged)
            current.revision += 1
            current.updated_at, current.updated_by = now, actor.telegram_id
            db.add(CmsSectionRevision(site_id=site, key=key, revision=current.revision,
                                      data=merged, actor=actor.telegram_id, saved_at=now))
            db.execute(delete(CmsSectionRevision).where(
                CmsSectionRevision.site_id == site, CmsSectionRevision.key == key,
                CmsSectionRevision.revision < current.revision - 30,
            ))
        result = view(db, current)
        db.add(CmsSave(site_id=site, key=key, actor=actor.telegram_id, request_id=request_id,
                       payload_digest=payload_digest, result=result.model_dump(mode="json"),
                       expires_at=now + timedelta(hours=12)))
        return result


@router.post("/sites/{site}/previews", status_code=201)
def create_preview(site: str, request: Request, response: Response,
                   body: PreviewRequest) -> Preview:
    no_store(response)
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)
    snapshot = source(site)
    with Session(engine) as db, db.begin():
        actor, desktop, now = admin(db, request, lock=True)
        rows = existing(db, site)
        if not rows or body.revisions != {row.key: row.revision for row in rows}:
            raise error(409, "cms_preview_stale", "Черновик изменился. Обновите редактор.")
        actor_id = actor.telegram_id
        db.execute(delete(CmsPreview).where(CmsPreview.site_id == site,
                                            CmsPreview.staff_id == actor_id,
                                            CmsPreview.expires_at <= now))
        count = db.scalar(select(func.count()).select_from(CmsPreview).where(
            CmsPreview.site_id == site, CmsPreview.staff_id == actor_id,
        ))
        if count is not None and count >= 12:
            raise error(429, "cms_preview_limit", "Слишком много предпросмотров. Повторите позже.")
        preview_id, expires = uuid4(), now + timedelta(minutes=10)
        data = {row.key: section_data(row) for row in rows}
        db.add(CmsPreview(id=preview_id, site_id=site, staff_id=actor_id,
                          session_id=desktop.id, expires_at=expires,
                          snapshot={"published": snapshot, "draft": data}))
        return Preview(id=preview_id, expiresAt=expires)


def preview_data(site: str, preview_id: UUID, request: Request) -> dict[str, object]:
    with Session(engine) as db:
        actor, desktop, now = admin(db, request)
        site_record(db, site)
        preview = db.get(CmsPreview, preview_id)
        if (preview is None or preview.site_id != site or preview.staff_id != actor.telegram_id
                or preview.session_id != desktop.id or preview.expires_at <= now):
            raise error(404, "cms_missing", "Предпросмотр недоступен или истёк.")
        return preview.snapshot


@router.get("/sites/{site}/previews/{preview_id}/page/{page}", response_class=Response)
def preview_html(site: str, preview_id: UUID, page: Page, request: Request) -> Response:
    data = preview_data(site, preview_id, request)
    prefix = f"/api/v1/cms/sites/{site}/previews/{preview_id}"
    try:
        html = renderer(f"/internal/render/{SITES[site]}/{page}", payload=data | {"prefix": prefix})
    except HTTPException as failure:
        if failure.status_code != 503:
            raise
        return Response(
            '<!doctype html><html lang="ru"><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<title>Предпросмотр недоступен</title>'
            '<h1>Предпросмотр временно недоступен</h1>'
            '<p>Вернитесь в редактор и откройте предпросмотр снова.</p></html>',
            status_code=503, media_type="text/html", headers=PREVIEW_HEADERS,
        )
    return Response(html, media_type="text/html", headers=PREVIEW_HEADERS)


@router.get("/sites/{site}/previews/{preview_id}/assets/{name}", response_class=Response)
def preview_asset(site: str, preview_id: UUID, name: str, request: Request) -> Response:
    data = preview_data(site, preview_id, request)
    if name in ASSETS:
        asset = renderer("/" + ("assets/" if name == "fonts.css" or name.endswith(".font") else "")
                         + name)
        return Response(asset, media_type=ASSETS[name], headers=PREVIEW_HEADERS)
    ext = name.rsplit(".", 1)[-1]
    if ext not in MEDIA or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,105}\.(webp|png|pdf)", name):
        raise error(404, "cms_missing", "Файл не найден.")
    published = data.get("published")
    version = published.get("version") if isinstance(published, dict) else None
    if ext in {"webp", "pdf"} and re.fullmatch(r"[a-f0-9]{64}", name.rsplit(".", 1)[0]):
        asset_id = name.rsplit(".", 1)[0]
        if asset_id not in dumps(data):
            raise error(404, "cms_missing", "Файл не найден.")
        from app.cms_media import read_asset

        return read_asset(site, asset_id, "image" if ext == "webp" else "original", PREVIEW_HEADERS)
    asset = renderer(f"/internal/media/{SITES[site]}/{version}/{name}", max_bytes=16_000_000)
    return Response(asset, media_type=MEDIA[ext], headers=PREVIEW_HEADERS)
