"""Opt-in local adapter for synthetic website intake. Never mount in the staff app."""

import os
from uuid import UUID

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.middleware.base import RequestResponseEndpoint

from app.booking import BookingFields, phone_number
from app.db import engine
from app.website_requests import create_website_booking_request

PILOT_DB = "booking_website_pilot"
PILOT_VENUES = {"restaurant", "beer-bar"}
LOOPBACK = {"localhost", "127.0.0.1", "::1"}


class PilotBookingRequest(BookingFields):
    model_config = ConfigDict(extra="forbid")

    id: UUID


class PilotReceipt(BaseModel):
    id: UUID


def create_app() -> FastAPI:
    """Fail closed before creating any routes or connecting to a database."""
    if os.getenv("WEBSITE_PILOT_ENABLED") != "1":
        raise RuntimeError("Set WEBSITE_PILOT_ENABLED=1 to run the local website pilot")
    venue_id = os.getenv("WEBSITE_PILOT_VENUE", "")
    if venue_id not in PILOT_VENUES:
        raise RuntimeError("Set WEBSITE_PILOT_VENUE to restaurant or beer-bar")
    if os.getenv("POSTGRES_DB") != PILOT_DB or engine.url.database != PILOT_DB:
        raise RuntimeError("Use the disposable booking_website_pilot database")
    if engine.url.host not in LOOPBACK:
        raise RuntimeError("Pilot PostgreSQL must be on loopback")

    notify_staff = os.getenv("WEBSITE_PILOT_NOTIFY_STAFF") == "1"
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def no_store(request: Request, call_next: RequestResponseEndpoint) -> Response:
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid_body(_request: Request, _error: RequestValidationError) -> JSONResponse:
        # FastAPI's default validation response includes submitted input.
        return JSONResponse(status_code=422, content={"detail": "Проверьте поля заявки"})

    @app.post("/api/booking-request", status_code=201)
    def submit(data: PilotBookingRequest) -> PilotReceipt:
        # Russian phone numbers with an all-zero area code are synthetic.
        if not phone_number(data.phone).startswith("+700000000"):
            raise HTTPException(422, "Для пилота используйте тестовый номер +7 000 000-00-XX")
        try:
            with Session(engine) as session, session.begin():
                receipt_id = create_website_booking_request(
                    session, venue_id, data.id, data, notify_staff=notify_staff,
                )
        except SQLAlchemyError as error:
            # Do not log SQL errors, which can include submitted parameters.
            raise HTTPException(503, "Тестовое хранилище недоступно") from error
        return PilotReceipt(id=receipt_id)

    return app


def pilot_port() -> int:
    try:
        port = int(os.getenv("WEBSITE_PILOT_PORT", "8700"))
    except ValueError as error:
        raise RuntimeError("WEBSITE_PILOT_PORT must be 1024–65535") from error
    if not 1024 <= port <= 65535:
        raise RuntimeError("WEBSITE_PILOT_PORT must be 1024–65535")
    return port


if __name__ == "__main__":
    uvicorn.run(
        create_app(), host="127.0.0.1", port=pilot_port(), proxy_headers=False, access_log=False,
    )
