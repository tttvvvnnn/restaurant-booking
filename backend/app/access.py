import os
from typing import Annotated, Literal

from fastapi import Cookie, Depends, HTTPException
from itsdangerous import BadData, URLSafeTimedSerializer
from sqlalchemy.orm import Session

from app.db import Staff, engine

SESSION_NAME = "booking_session"
SESSION_SECONDS = 3600
Role = Literal["admin", "waiter"]


def serializer() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(os.environ["SESSION_SECRET"], salt=SESSION_NAME)


def staff_role(telegram_id: int) -> Role:
    with Session(engine) as session:
        staff = session.get(Staff, telegram_id)
        if staff and staff.active:
            if staff.role == "admin":
                return "admin"
            if staff.role == "waiter":
                return "waiter"
    raise HTTPException(403, "Нет доступа")


def authenticated(
    session_cookie: Annotated[str | None, Cookie(alias=SESSION_NAME)] = None,
) -> int:
    if not session_cookie:
        raise HTTPException(401, "Откройте приложение в Telegram")
    try:
        telegram_id = int(serializer().loads(session_cookie, max_age=SESSION_SECONDS))
    except (BadData, TypeError, ValueError) as error:
        raise HTTPException(401, "Сеанс истёк") from error
    staff_role(telegram_id)
    return telegram_id


Employee = Annotated[int, Depends(authenticated)]


def require_admin(actor: Employee) -> int:
    if staff_role(actor) != "admin":
        raise HTTPException(403, "Действие доступно администратору")
    return actor


Administrator = Annotated[int, Depends(require_admin)]
