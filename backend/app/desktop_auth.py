import base64
import json
import logging
from datetime import datetime, timedelta
from hmac import digest as hmac_digest
from secrets import token_urlsafe
from urllib.parse import parse_qsl
from uuid import UUID

from aiogram.utils.web_app import parse_webapp_init_data
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.access import (
    DESKTOP_IDLE,
    DESKTOP_MAX,
    SESSION_NAME,
    Role,
    active_role,
    db_now,
    desktop_actor,
    desktop_csrf,
    mini_staff,
    require_mini_origin,
    require_origin,
)
from app.auth_models import DesktopSession, OIDCAttempt, OIDCIdentity
from app.db import Staff, engine
from app.desktop_config import (
    BINDING_COOKIE,
    CALLBACK_PATH,
    DESKTOP_COOKIE,
    SMOKE_COOKIE,
    DesktopConfig,
    desktop_config,
    digest,
)
from app.mini_auth import fresh
from app.telegram_oidc import ISSUER, OIDCRejected, TelegramIdentity, authorization_url, exchange

router = APIRouter(prefix="/api/v1/auth", tags=["authentication"])
ATTEMPT_TTL = timedelta(minutes=5)
SMOKE_TTL = timedelta(minutes=15)
ACTIVITY_THRESHOLD = timedelta(seconds=30)
# Telegram's public third-party verification key for regular bots, including our staging bot.
MINI_APP_KEY = Ed25519PublicKey.from_public_bytes(bytes.fromhex(
    "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d"
))


class CallbackAccessFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        return not (
            isinstance(args, tuple) and len(args) >= 3
            and isinstance(args[2], str) and CALLBACK_PATH in args[2]
        )


logging.getLogger("uvicorn.access").addFilter(CallbackAccessFilter())


class SessionView(BaseModel):
    role: Role
    display_name: str | None
    csrf: str


class SessionItem(BaseModel):
    id: UUID
    created_at: datetime
    last_interaction_at: datetime
    expires_at: datetime
    current: bool


class SmokeResult(BaseModel):
    id_verified: bool
    nonce_verified: bool
    sub_stable: bool | None
    mini_app_id_matches: bool


def no_store(response: Response) -> Response:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


def secure_cookie(response: Response, name: str, value: str, ttl: timedelta) -> None:
    response.set_cookie(name, value, max_age=int(ttl.total_seconds()), secure=True,
                        httponly=True, samesite="lax", path="/")


def clear_cookie(response: Response, name: str, path: str = "/") -> None:
    response.delete_cookie(name, path=path, secure=True, httponly=True, samesite="lax")


def result_page(status: str) -> Response:
    return no_store(RedirectResponse("/desktop.html?login=" + status, status_code=303))


def get_config(request: Request) -> DesktopConfig:
    config = desktop_config(request)
    if not config:
        raise HTTPException(404, "Вход на компьютере недоступен")
    return config


def cookie_value(request: Request, name: str) -> str:
    value = request.cookies.get(name, "")
    return value if len(value) == 43 and value.isascii() else ""


@router.get("/desktop/status")
def status(request: Request, response: Response) -> dict[str, str]:
    no_store(response)
    config = desktop_config(request)
    return {"mode": config.mode if config else "off"}


@router.get("/desktop/start", response_class=RedirectResponse)
def start(request: Request) -> Response:
    config = get_config(request)
    state, nonce, verifier = token_urlsafe(32), token_urlsafe(32), token_urlsafe(48)
    binding = cookie_value(request, BINDING_COOKIE) or token_urlsafe(32)
    url = authorization_url(config, state, verifier, nonce)
    with Session(engine) as session, session.begin():
        now = db_now(session)
        session.execute(delete(OIDCAttempt).where(OIDCAttempt.expires_at <= now))
        session.add(OIDCAttempt(
            state_digest=digest(state), binding_digest=digest(binding), verifier=verifier,
            nonce=nonce, mode=config.mode, client_id=config.client_id,
            initiated_at=now, expires_at=now + ATTEMPT_TTL,
        ))
    response = RedirectResponse(url, status_code=303)
    secure_cookie(response, BINDING_COOKIE, binding, SMOKE_TTL)
    return no_store(response)


def consume_attempt(config: DesktopConfig, state: str, binding: str) -> tuple[str, str, datetime]:
    with Session(engine) as session, session.begin():
        now = db_now(session)
        row = session.execute(
            update(OIDCAttempt)
            .where(
                OIDCAttempt.state_digest == digest(state),
                OIDCAttempt.binding_digest == digest(binding),
                OIDCAttempt.mode == config.mode,
                OIDCAttempt.client_id == config.client_id,
                OIDCAttempt.consumed_at.is_(None),
                OIDCAttempt.expires_at > now,
            )
            .values(consumed_at=now)
            .returning(OIDCAttempt.verifier, OIDCAttempt.nonce, OIDCAttempt.initiated_at)
        ).one_or_none()
        if row is None or row.verifier is None or row.nonce is None:
            raise OIDCRejected()
        session.execute(update(OIDCAttempt).where(OIDCAttempt.state_digest == digest(state))
                        .values(verifier=None, nonce=None))
        return row.verifier, row.nonce, row.initiated_at


def issue_session(config: DesktopConfig, identity: TelegramIdentity, initiated_at: datetime) -> str:
    token = token_urlsafe(32)
    with Session(engine) as session, session.begin():
        staff = session.get(Staff, identity.telegram_id, with_for_update=True)
        active_role(staff)
        assert staff is not None
        if staff.auth_not_before is not None and initiated_at <= staff.auth_not_before:
            raise HTTPException(403, "Войдите повторно")
        subject_key = (ISSUER, config.client_id, identity.subject)
        linked = session.get(OIDCIdentity, subject_key)
        prior = session.scalar(select(OIDCIdentity).where(
            OIDCIdentity.issuer == ISSUER,
            OIDCIdentity.client_id == config.client_id,
            OIDCIdentity.staff_id == staff.telegram_id,
        ))
        if ((linked and linked.staff_id != staff.telegram_id)
                or (prior and prior.subject != identity.subject)):
            raise HTTPException(403, "Нет доступа")
        now = db_now(session)
        if linked is None:
            session.add(OIDCIdentity(issuer=ISSUER, client_id=config.client_id,
                                     subject=identity.subject, staff_id=staff.telegram_id,
                                     linked_at=now))
        session.execute(delete(DesktopSession).where(DesktopSession.expires_at <= now))
        session.add(DesktopSession(
            staff_id=staff.telegram_id, token_digest=digest(token), epoch=staff.session_epoch,
            created_at=now, last_interaction_at=now, expires_at=now + DESKTOP_MAX,
        ))
    return token


def smoke_digest(config: DesktopConfig, value: str) -> str:
    return hmac_digest(config.client_secret.encode(), ("oidc-smoke:" + value).encode(),
                       "sha256").hex()


def smoke_attempt(
    session: Session, config: DesktopConfig, request: Request, now: datetime
) -> OIDCAttempt | None:
    marker = cookie_value(request, SMOKE_COOKIE)
    binding = cookie_value(request, BINDING_COOKIE)
    if not marker or not binding:
        return None
    return session.scalar(select(OIDCAttempt).where(
        OIDCAttempt.smoke_key == digest(marker),
        OIDCAttempt.binding_digest == digest(binding),
        OIDCAttempt.mode == "smoke",
        OIDCAttempt.client_id == config.client_id,
        OIDCAttempt.expires_at > now,
    ))


def record_smoke(config: DesktopConfig, request: Request, state: str,
                 identity: TelegramIdentity) -> str:
    marker = token_urlsafe(32)
    id_hash = smoke_digest(config, f"id:{identity.telegram_id}")
    sub_hash = smoke_digest(config, f"sub:{identity.subject}")
    with Session(engine) as session, session.begin():
        now = db_now(session)
        previous = smoke_attempt(session, config, request, now)
        stable = None if previous is None else (
            previous.smoke_id == id_hash and previous.smoke_subject == sub_hash
        )
        result = session.get(OIDCAttempt, digest(state), with_for_update=True)
        if result is None or result.expires_at <= now:
            raise OIDCRejected()
        result.smoke_key = digest(marker)
        result.smoke_id = id_hash
        result.smoke_subject = sub_hash
        result.smoke_stable = stable
        result.expires_at = now + SMOKE_TTL
    return marker


@router.get("/desktop/callback", response_class=RedirectResponse)
def callback(request: Request) -> Response:
    config = get_config(request)
    state = request.query_params.get("state", "")
    code = request.query_params.get("code", "")
    binding = cookie_value(request, BINDING_COOKIE)
    if (
        len(state) != 43 or not state.isascii() or not binding
        or len(request.query_params.getlist("state")) != 1
        or len(request.query_params.getlist("code")) > 1
    ):
        return result_page("invalid")
    try:
        verifier, nonce, initiated_at = consume_attempt(config, state, binding)
        if not 0 < len(code) <= 4096 or "error" in request.query_params:
            return result_page("invalid")
        identity = exchange(config, code, verifier, nonce)
        if config.mode == "smoke":
            marker = record_smoke(config, request, state, identity)
            response = result_page("smoke")
            secure_cookie(response, BINDING_COOKIE, binding, SMOKE_TTL)
            secure_cookie(response, SMOKE_COOKIE, marker, SMOKE_TTL)
            return response
        token = issue_session(config, identity, initiated_at)
    except OIDCRejected:
        return result_page("invalid")
    except (HTTPException, IntegrityError):
        return result_page("denied")
    except SQLAlchemyError:
        return result_page("unavailable")
    response = result_page("ok")
    clear_cookie(response, BINDING_COOKIE)
    clear_cookie(response, SMOKE_COOKIE)
    secure_cookie(response, DESKTOP_COOKIE, token, DESKTOP_MAX)
    return response


@router.post("/desktop/smoke/compare")
async def compare_mini_app(request: Request, response: Response) -> SmokeResult:
    no_store(response)
    config = get_config(request)
    if config.mode != "smoke" or not config.client_id.isdecimal():
        raise HTTPException(404, "Проверка недоступна")
    require_origin(request, config.origin, "smoke")
    # Avoid logging or reflecting validation inputs, which contain Telegram credentials.
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 32768:
            raise HTTPException(413, "Слишком большой запрос")
        body.extend(chunk)
    try:
        raw = json.loads(body)["init_data"]
        if not isinstance(raw, str) or not 1 <= len(raw) <= 16384:
            raise ValueError
        pairs = parse_qsl(raw, strict_parsing=True)
        fields = dict(pairs)
        if len(pairs) != len(fields):
            raise ValueError
        signed = "\n".join(f"{key}={value}" for key, value in sorted(fields.items())
                           if key not in {"hash", "signature"})
        message = f"{config.client_id}:WebAppData\n{signed}".encode()
        signature = fields["signature"]
        MINI_APP_KEY.verify(base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)),
                            message)
        data = parse_webapp_init_data(raw)
    except (ValueError, KeyError, TypeError, InvalidSignature):
        raise HTTPException(401, "Недействительные данные Telegram") from None
    with Session(engine) as session:
        now = db_now(session)
        proof = smoke_attempt(session, config, request, now)
        if proof is None or proof.smoke_id is None:
            raise HTTPException(401, "Начните проверку заново")
        fresh(data, now)
        assert data.user is not None
        return SmokeResult(id_verified=True, nonce_verified=True, sub_stable=proof.smoke_stable,
                           mini_app_id_matches=proof.smoke_id == smoke_digest(
                               config, f"id:{data.user.id}"))


@router.get("/desktop/session")
def current_session(request: Request, response: Response) -> SessionView:
    no_store(response)
    with Session(engine) as session:
        staff, _, token, _ = desktop_actor(session, request)
        return SessionView(role=active_role(staff), display_name=staff.display_name,
                           csrf=desktop_csrf(token))


@router.get("/desktop/sessions")
def sessions(request: Request, response: Response) -> list[SessionItem]:
    no_store(response)
    with Session(engine) as session:
        staff, current, _, now = desktop_actor(session, request)
        rows = session.scalars(select(DesktopSession).where(
            DesktopSession.staff_id == staff.telegram_id,
            DesktopSession.epoch == staff.session_epoch,
            DesktopSession.revoked_at.is_(None),
            DesktopSession.expires_at > now,
            DesktopSession.last_interaction_at > now - DESKTOP_IDLE,
        ).order_by(DesktopSession.last_interaction_at.desc()))
        return [SessionItem(id=row.id, created_at=row.created_at,
                            last_interaction_at=row.last_interaction_at,
                            expires_at=row.expires_at, current=row.id == current.id)
                for row in rows]


@router.post("/desktop/activity", status_code=204)
def activity(request: Request, response: Response) -> None:
    no_store(response)
    with Session(engine) as session, session.begin():
        _, current, _, now = desktop_actor(session, request, lock=True)
        if now - current.last_interaction_at >= ACTIVITY_THRESHOLD:
            current.last_interaction_at = now


@router.delete("/desktop/sessions/{session_id}", status_code=204)
def revoke(session_id: UUID, request: Request, response: Response) -> None:
    no_store(response)
    with Session(engine) as session, session.begin():
        staff, current, _, now = desktop_actor(session, request, lock=True)
        result = session.scalar(update(DesktopSession).where(
            DesktopSession.id == session_id, DesktopSession.staff_id == staff.telegram_id,
            DesktopSession.epoch == staff.session_epoch,
        ).values(revoked_at=now).returning(DesktopSession.id))
        if result is None:
            raise HTTPException(404, "Сеанс не найден")
    if result == current.id:
        clear_cookie(response, DESKTOP_COOKIE)


@router.post("/desktop/logout", status_code=204)
def logout(request: Request, response: Response) -> None:
    no_store(response)
    with Session(engine) as session, session.begin():
        _, current, _, now = desktop_actor(session, request, lock=True)
        current.revoked_at = now
    clear_cookie(response, DESKTOP_COOKIE)


@router.post("/logout-all", status_code=204)
def logout_all(request: Request, response: Response) -> None:
    no_store(response)
    with Session(engine) as session, session.begin():
        if DESKTOP_COOKIE in request.cookies:
            staff, _, _, now = desktop_actor(session, request, lock=True)
        else:
            require_mini_origin(request)
            if request.headers.get("X-Booking-CSRF") != "mini-app":
                raise HTTPException(403, "Недействительный запрос")
            staff = mini_staff(session, request.cookies.get(SESSION_NAME), lock=True)
            now = db_now(session)
        staff.session_epoch += 1
        staff.auth_not_before = now
        session.execute(update(DesktopSession).where(
            DesktopSession.staff_id == staff.telegram_id, DesktopSession.revoked_at.is_(None),
        ).values(revoked_at=now))
    clear_cookie(response, DESKTOP_COOKIE)
    clear_cookie(response, SESSION_NAME, path="/api")
