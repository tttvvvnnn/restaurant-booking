"""Excel catalog download, preview and atomic import."""
import os
from hashlib import sha256
from typing import Annotated, Literal
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile

from defusedxml.common import DefusedXmlException  # type: ignore[import-untyped]
from fastapi import APIRouter, Header, Request, Response
from itsdangerous import BadData, URLSafeTimedSerializer
from openpyxl.utils.exceptions import InvalidFileException  # type: ignore[import-untyped]
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.cms import Section, admin, error, no_store, row_for, site_record, view
from app.cms_catalog import categories_adapter
from app.cms_excel import MAX_BODY, merge_groups, read_rows, workbook_bytes
from app.cms_models import CmsSectionRevision
from app.cms_publications import audit
from app.db import engine

router = APIRouter(prefix="/api/v1/cms/sites/{site}/catalog/{key}/excel", tags=["CMS Excel"])
Catalog = Literal["menuCatalog", "drinksCatalog"]
Mode = Literal["merge", "replace"]
MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def signer() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(os.environ["SESSION_SECRET"], salt="cms-excel-import")


def require_upload_access(site: str, request: Request) -> None:
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)


async def workbook_body(request: Request) -> bytes:
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_BODY:
            raise error(413, "cms_excel_size", "Размер файла Excel превышает 2 МБ.")
        data.extend(chunk)
    return bytes(data)


@router.get("/{kind}", response_class=Response)
def download(site: str, key: Catalog, kind: Literal["template", "export"], request: Request) -> Response:
    with Session(engine) as db:
        admin(db, request)
        site_record(db, site)
        row = row_for(db, site, key)
        groups = categories_adapter.validate_python(row.data["categories"])
    if kind == "template":
        groups = categories_adapter.validate_python([{
            "id": "sample-group", "name": "Пример категории", "description": "", "visible": True,
            "items": [{
                "id": "sample-item", "title": "Пример позиции", "description": "", "composition": "",
                "visible": True, "available": True, "variants": [{
                    "id": "sample-variant", "amountMinor": 25000, "size": "250", "unit": "г", "available": True,
                }],
            }],
        }])
    return Response(workbook_bytes(groups), media_type=MIME, headers={
        "Cache-Control": "private, no-store", "Content-Disposition": f'attachment; filename="{kind}.xlsx"',
    })


def parsed(data: bytes):
    try:
        return read_rows(data)
    except (ValueError, KeyError, TypeError, BadZipFile, InvalidFileException, DefusedXmlException, ParseError) as failure:
        raise error(422, "cms_excel_file", "Книга повреждена или не соответствует шаблону Excel.") from failure


def merge(previous, groups, mode: Mode):
    try:
        return merge_groups(previous, groups, mode == "replace")
    except ValueError as failure:
        raise error(422, "cms_excel_catalog", "Результат нарушает ограничения каталога.") from failure


@router.post("/preview")
async def preview(site: str, key: Catalog, mode: Mode, request: Request, response: Response) -> dict[str, object]:
    no_store(response)
    await run_in_threadpool(require_upload_access, site, request)
    data = await workbook_body(request)
    return await run_in_threadpool(preview_workbook, site, key, mode, request, data)


def preview_workbook(site: str, key: Catalog, mode: Mode, request: Request, data: bytes) -> dict[str, object]:
    groups, errors = parsed(data)
    with Session(engine) as db:
        actor, _, _ = admin(db, request)
        site_record(db, site)
        row = row_for(db, site, key)
        if errors:
            return {"errors": errors, "invalid": len(errors), "token": None}
        previous = categories_adapter.validate_python(row.data["categories"])
        _, counts = merge(previous, groups, mode)
        claims = [site, key, mode, row.revision, actor.telegram_id, sha256(data).hexdigest()]
        return {**counts, "errors": [], "invalid": 0, "token": signer().dumps(claims)}


@router.post("/apply")
async def apply(
    site: str, key: Catalog, mode: Mode, request: Request, response: Response,
    token: Annotated[str, Header(alias="X-CMS-Excel-Preview", max_length=1024)],
    confirmed: bool = False,
) -> Section:
    no_store(response)
    await run_in_threadpool(require_upload_access, site, request)
    data = await workbook_body(request)
    return await run_in_threadpool(apply_workbook, site, key, mode, request, token, confirmed, data)


def apply_workbook(
    site: str, key: Catalog, mode: Mode, request: Request, token: str, confirmed: bool, data: bytes,
) -> Section:
    try:
        claims = signer().loads(token, max_age=900)
    except BadData as failure:
        raise error(409, "cms_excel_stale", "Снова проверьте файл перед импортом.") from failure
    if mode == "replace" and not confirmed:
        raise error(422, "cms_excel_confirmation", "Подтвердите полную замену каталога.")
    with Session(engine) as db, db.begin():
        actor, _, now = admin(db, request, lock=True)
        site_record(db, site, lock=True)
        if (not isinstance(claims, list) or len(claims) != 6
                or claims[:3] != [site, key, mode]
                or claims[4:] != [actor.telegram_id, sha256(data).hexdigest()]):
            raise error(409, "cms_excel_stale", "Адресат или файл изменился. Повторите проверку.")
        row = row_for(db, site, key, lock=True)
        if claims[3] != row.revision:
            raise error(409, "cms_excel_stale", "Черновик изменился. Повторите проверку.")
        groups, errors = parsed(data)
        if errors:
            raise error(422, "cms_excel_rows", "Исправьте ошибки в файле.")
        previous = categories_adapter.validate_python(row.data["categories"])
        result, counts = merge(previous, groups, mode)
        if result != previous:
            row.data = row.data | {"categories": result}
            row.revision += 1
            row.updated_at, row.updated_by = now, actor.telegram_id
            db.add(CmsSectionRevision(site_id=site, key=key, revision=row.revision,
                                      data=row.data, actor=actor.telegram_id, saved_at=now))
            audit(db, site, "excel_imported", now, actor.telegram_id, actor.display_name or actor.username,
                  data={"section": key, "revision": row.revision, "mode": mode, **counts})
        return view(db, row)
