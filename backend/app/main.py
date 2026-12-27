import os
from datetime import UTC, datetime
from typing import Literal

from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.access import (
    SESSION_NAME,
    SESSION_SECONDS,
    Employee,
    active_role,
    db_now,
    require_mini_origin,
    serializer,
    staff_role,
)
from app.admin import router as admin_router
from app.booking import router as booking_router
from app.booking_models import VenueRecord
from app.closures import router as closure_router
from app.cms import router as cms_router
from app.cms_chooser import router as cms_chooser_router
from app.cms_excel_api import router as cms_excel_router
from app.cms_media import router as cms_media_router
from app.cms_publications import publication_lifespan
from app.cms_publications import router as cms_publication_router
from app.db import Staff, engine
from app.desktop_auth import router as desktop_auth_router
from app.desktop_events import router as desktop_events_router
from app.desktop_insights import router as desktop_insights_router
from app.mini_auth import consume_proof, fresh, verify_init_data
from app.website_intake import router as website_intake_router
from app.website_request_staff import router as website_request_router

app = FastAPI(title="Restaurant Booking", lifespan=publication_lifespan)
app.include_router(booking_router)
app.include_router(admin_router)
app.include_router(desktop_auth_router)
app.include_router(closure_router)
app.include_router(website_request_router)
app.include_router(website_intake_router)
app.include_router(cms_router)
app.include_router(cms_chooser_router)
app.include_router(cms_media_router)
app.include_router(cms_excel_router)
app.include_router(cms_publication_router)
app.include_router(desktop_insights_router)
app.include_router(desktop_events_router)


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
def login(payload: TelegramLogin, response: Response, request: Request) -> None:
    require_mini_origin(request)
    data = verify_init_data(payload.init_data)
    fresh(data, datetime.now(UTC))
    if data.user is None:
        raise HTTPException(401, "Откройте приложение заново в Telegram")
    with Session(engine) as session, session.begin():
        staff = session.get(Staff, data.user.id, with_for_update=True)
        now = db_now(session)
        fresh(data, now)
        active_role(staff)
        assert staff is not None
        if (
            staff.auth_not_before is not None
            and int(data.auth_date.timestamp()) <= int(staff.auth_not_before.timestamp()) + 30
        ):
            raise HTTPException(401, "Откройте приложение заново в Telegram")
        consume_proof(session, data, now)
        name = " ".join(
            part.strip() for part in (data.user.first_name, data.user.last_name)
            if part and part.strip()
        )
        staff.display_name = name[:160] or None
        staff.username = data.user.username[:64] if data.user.username else None
        staff.requested = False
        claims = {"id": staff.telegram_id, "epoch": staff.session_epoch}
    response.set_cookie(
        SESSION_NAME,
        serializer().dumps(claims),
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
