import os
from datetime import UTC, datetime, timedelta
from typing import Literal

from aiogram.utils.web_app import safe_parse_webapp_init_data
from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import select, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, SESSION_SECONDS, Employee, serializer, staff_role
from app.admin import router as admin_router
from app.booking import router as booking_router
from app.booking_models import VenueRecord
from app.closures import router as closure_router
from app.db import engine
from app.staff_profiles import record_profile
from app.website_request_staff import router as website_request_router

app = FastAPI(title="Restaurant Booking")
app.include_router(booking_router)
app.include_router(admin_router)
app.include_router(closure_router)
app.include_router(website_request_router)


class TelegramLogin(BaseModel):
    init_data: str = Field(min_length=1, max_length=16384)


class Venue(BaseModel):
    id: str
    name: str


class VenueList(BaseModel):
    role: Literal["admin", "waiter"]
    venues: list[Venue]
    version: str | None = None


@app.get("/api/health/live", include_in_schema=False)
def live() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/health/ready", include_in_schema=False)
def ready() -> dict[str, str]:
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT telegram_id FROM staff LIMIT 1"))
            connection.execute(text("SELECT id FROM reservations LIMIT 1"))
    except SQLAlchemyError as error:
        raise HTTPException(503, "Database not ready") from error
    return {"status": "ok"}


@app.post("/api/v1/auth/telegram", status_code=204)
def login(request: TelegramLogin, response: Response) -> None:
    token = os.getenv("BOT_TOKEN")
    if not token:
        raise HTTPException(503, "Вход через Telegram ещё не настроен")
    try:
        data = safe_parse_webapp_init_data(token=token, init_data=request.init_data)
    except (ValueError, KeyError) as error:
        raise HTTPException(401, "Недействительные данные Telegram") from error
    age = datetime.now(UTC) - data.auth_date
    if data.user is None or not timedelta(seconds=-30) <= age <= timedelta(minutes=5):
        raise HTTPException(401, "Откройте приложение заново в Telegram")
    staff_role(data.user.id)
    record_profile(data.user.id, data.user.first_name, data.user.last_name, data.user.username,
                   request_access=False)
    response.set_cookie(
        SESSION_NAME,
        serializer().dumps(data.user.id),
        max_age=SESSION_SECONDS,
        path="/api",
        httponly=True,
        secure=os.getenv("PUBLIC_URL", "").startswith("https://"),
        samesite="lax",
    )


@app.get("/api/v1/venues", response_model_exclude_none=True)
def venues(actor: Employee) -> VenueList:
    version = None
    if os.getenv("BOOKING_DEPLOY_ENV") == "restaurant-booking-staging":
        version = os.getenv("APP_VERSION") or None
    with Session(engine) as session:
        venues = session.scalars(select(VenueRecord).order_by(VenueRecord.id.desc()))
        return VenueList(role=staff_role(actor),
                         venues=[Venue(id=v.id, name=v.name) for v in venues],
                         version=version)
