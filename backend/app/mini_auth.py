import os
from datetime import datetime, timedelta
from urllib.parse import parse_qsl

from aiogram.utils.web_app import WebAppInitData, safe_parse_webapp_init_data
from fastapi import HTTPException
from sqlalchemy import delete
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.auth_models import MiniAppProof
from app.desktop_config import digest

MAX_AGE = timedelta(minutes=5)
FUTURE_ALLOWANCE = timedelta(seconds=30)


def fresh(data: WebAppInitData, now: datetime) -> None:
    if data.user is None or not -FUTURE_ALLOWANCE <= now - data.auth_date <= MAX_AGE:
        raise HTTPException(401, "Откройте приложение заново в Telegram")


def verify_init_data(raw: str) -> WebAppInitData:
    token = os.getenv("BOT_TOKEN")
    if not token:
        raise HTTPException(503, "Вход через Telegram ещё не настроен")
    try:
        fields = parse_qsl(raw, strict_parsing=True)
        if len(dict(fields)) != len(fields):
            raise ValueError
        return safe_parse_webapp_init_data(token=token, init_data=raw)
    except (ValueError, KeyError):
        raise HTTPException(401, "Недействительные данные Telegram") from None


def consume_proof(session: Session, data: WebAppInitData, now: datetime) -> None:
    assert data.user is not None
    # The validated Telegram hash is independent of percent encoding and field order.
    fingerprint = digest(f"{os.getenv('BOOKING_DEPLOY_ENV')}:{data.user.id}:{data.hash}")
    session.execute(delete(MiniAppProof).where(MiniAppProof.expires_at < now))
    created = session.scalar(
        insert(MiniAppProof)
        .values(digest=fingerprint, expires_at=data.auth_date + MAX_AGE)
        .on_conflict_do_nothing()
        .returning(MiniAppProof.digest)
    )
    if not created:
        raise HTTPException(401, "Откройте приложение заново в Telegram")
