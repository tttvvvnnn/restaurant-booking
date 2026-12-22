import os
from datetime import datetime, timedelta
from hmac import compare_digest
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import Cookie, Depends, HTTPException, Request
from itsdangerous import BadData, URLSafeTimedSerializer
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.auth_models import DesktopSession
from app.db import Staff, engine
from app.desktop_config import (
    DESKTOP_COOKIE,
    PRODUCTION_ORIGIN,
    STAGING_ORIGIN,
    desktop_config,
    digest,
)

SESSION_NAME = "booking_session"
SESSION_SECONDS = 3600
DESKTOP_IDLE = timedelta(hours=1)
DESKTOP_MAX = timedelta(hours=12)
Role = Literal["admin", "waiter"]


def serializer() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(os.environ["SESSION_SECRET"], salt=SESSION_NAME)


def db_now(session: Session) -> datetime:
    return session.execute(select(func.clock_timestamp())).scalar_one()


def active_role(staff: Staff | None) -> Role:
    if staff and staff.active:
        if staff.role == "admin":
            return "admin"
        if staff.role == "waiter":
            return "waiter"
    raise HTTPException(403, "Нет доступа")


def staff_role(telegram_id: int) -> Role:
    with Session(engine) as session:
        return active_role(session.get(Staff, telegram_id))


def read_mini_cookie(value: str | None) -> tuple[int, int]:
    if not value:
        raise HTTPException(401, "Откройте приложение в Telegram")
    try:
        claims = serializer().loads(value, max_age=SESSION_SECONDS)
        if type(claims) is int or isinstance(claims, str):
            # Legacy rollout path. Epoch changes permanently invalidate old cookies.
            if (os.getenv("DESKTOP_AUTH_MODE") == "enabled"
                    and os.getenv("DESKTOP_OIDC_VERIFIED") == "true"):
                raise ValueError
            return int(claims), 0
        if type(claims["id"]) is int and type(claims["epoch"]) is int:
            return claims["id"], claims["epoch"]
    except (BadData, KeyError, TypeError, ValueError):
        pass
    raise HTTPException(401, "Сеанс истёк")


def mini_staff(session: Session, value: str | None, *, lock: bool = False) -> Staff:
    telegram_id, epoch = read_mini_cookie(value)
    staff = session.get(Staff, telegram_id, with_for_update=lock)
    active_role(staff)
    assert staff is not None
    if staff.session_epoch != epoch:
        raise HTTPException(401, "Сеанс истёк")
    return staff


def _http_origin(url: str) -> str | None:
    try:
        parts = urlsplit(url)
        if (
            parts.scheme not in {"http", "https"} or not parts.hostname
            or parts.username is not None or parts.password is not None
        ):
            return None
        host = parts.hostname
        if ":" in host:
            host = f"[{host}]"
        port = parts.port
        default_port = 443 if parts.scheme == "https" else 80
        if port is not None and port != default_port:
            host += f":{port}"
        return f"{parts.scheme}://{host}"
    except ValueError:
        return None


def require_mini_origin(request: Request) -> None:
    # Mini App fetches run on the app's origin, including inside Telegram Web.
    # Proxy and Host headers do not establish the browser origin.
    expected = _http_origin(os.getenv("PUBLIC_URL", ""))
    origins = request.headers.getlist("origin")
    if not origins:
        referers = request.headers.getlist("referer")
        origins = [_http_origin(referers[0]) or ""] if len(referers) == 1 else []
    if not expected or origins != [expected]:
        raise HTTPException(403, "Недействительный источник запроса")

def desktop_csrf(token: str) -> str:
    return digest("desktop-csrf:" + token)


def require_origin(request: Request, origin: str, csrf: str) -> None:
    supplied = request.headers.get("X-Booking-CSRF", "")
    if (
        not origin
        or request.headers.get("origin") != origin
        or not supplied.isascii()
        or not compare_digest(supplied, csrf)
    ):
        raise HTTPException(403, "Недействительный запрос")


def desktop_actor(
    session: Session, request: Request, *, lock: bool = False
) -> tuple[Staff, DesktopSession, str, datetime]:
    config = desktop_config(request)
    token = request.cookies.get(DESKTOP_COOKIE, "")
    if not config or config.mode != "enabled" or len(token) != 43 or not token.isascii():
        raise HTTPException(401, "Сеанс истёк")
    row = session.scalar(select(DesktopSession).where(DesktopSession.token_digest == digest(token)))
    if row is None:
        raise HTTPException(401, "Сеанс истёк")
    # Keep one lock order for login, activity, single revocation and logout-all.
    staff = session.get(Staff, row.staff_id, with_for_update=lock)
    if lock:
        locked = session.scalar(select(DesktopSession).where(DesktopSession.id == row.id)
                                .execution_options(populate_existing=True).with_for_update())
        if locked is None:
            raise HTTPException(401, "Сеанс истёк")
        row = locked
    active_role(staff)
    assert staff is not None
    now = db_now(session)
    if (
        row.epoch != staff.session_epoch
        or row.revoked_at is not None
        or now >= row.expires_at
        or now - row.last_interaction_at >= DESKTOP_IDLE
    ):
        raise HTTPException(401, "Сеанс истёк")
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        require_origin(request, config.origin, desktop_csrf(token))
    return staff, row, token, now


def authenticated(
    request: Request,
    session_cookie: Annotated[str | None, Cookie(alias=SESSION_NAME)] = None,
) -> int:
    with Session(engine) as session:
        if DESKTOP_COOKIE in request.cookies or "https://" + request.url.netloc in {
            STAGING_ORIGIN, PRODUCTION_ORIGIN,
        }:
            return desktop_actor(session, request)[0].telegram_id
        staff = mini_staff(session, session_cookie)
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            require_mini_origin(request)
        return staff.telegram_id


Employee = Annotated[int, Depends(authenticated)]


def require_admin(actor: Employee) -> int:
    if staff_role(actor) != "admin":
        raise HTTPException(403, "Действие доступно администратору")
    return actor


Administrator = Annotated[int, Depends(require_admin)]
