"""Authenticated relay to the publisher's private media library."""

from collections.abc import AsyncIterator
from urllib.parse import urlsplit

import httpx2
from fastapi import APIRouter, Request, Response
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.cms import SITES, admin, error, no_store, site_record
from app.cms_publications import publisher_url
from app.db import engine

router = APIRouter(prefix="/api/v1/cms", tags=["CMS"])
MAX_FILE = 20 * 1024 * 1024
MAX_REPLY = 4 * 1024 * 1024


def authorize(site: str, request: Request) -> None:
    with Session(engine) as db:
        admin(db, request)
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
                request.method, f"{base}/internal/media/{SITES[site]}",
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
