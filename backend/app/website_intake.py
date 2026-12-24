"""Authenticated server-to-server intake for the public site adapters."""

import os
from datetime import timedelta
from secrets import compare_digest
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import ConfigDict, ValidationError
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from app.booking import BookingFields, phone_number
from app.db import engine
from app.website_requests import create_website_booking_request

router = APIRouter(include_in_schema=False)
VENUES = {"beer-bar": "BAR", "restaurant": "REST"}
MAX_BODY = 8192
ERROR_CODES = {"uuid_conflict", "duplicate", "duplicate_changed", "slot_unavailable"}


class Intake(BookingFields):
    model_config = ConfigDict(extra="forbid")
    id: UUID


def reply(status: int, code: str) -> JSONResponse:
    return JSONResponse({"code": code}, status_code=status, headers={"Cache-Control": "no-store"})


def save(venue: str, data: Intake) -> JSONResponse:
    try:
        with Session(engine) as session, session.begin():
            create_website_booking_request(
                session, venue, data.id, data,
                notify_staff=os.getenv("WEBSITE_INTAKE_NOTIFY") == "1",
                deduplicate_for=timedelta(minutes=5),
            )
    except HTTPException as error:
        code = (error.headers or {}).get("X-Website-Intake-Error", "")
        return reply(error.status_code, code if code in ERROR_CODES else "invalid")
    except SQLAlchemyError:
        # Database exceptions can contain submitted parameters.
        return reply(503, "unavailable")
    return reply(201, "accepted")


@router.post("/internal/website-booking/{venue}")
async def submit(venue: str, request: Request) -> JSONResponse:
    mode = os.getenv("WEBSITE_INTAKE_MODE", "off")
    deployment = os.getenv("BOOKING_DEPLOY_ENV")
    if venue not in VENUES or (deployment, mode) not in {
        ("restaurant-booking-staging", "synthetic"),
        ("restaurant-booking", "live"),
    }:
        return reply(404, "unavailable")

    other_venue = "REST" if venue == "beer-bar" else "BAR"
    secret = os.getenv(f"WEBSITE_INTAKE_TOKEN_{VENUES[venue]}", "")
    other_secret = os.getenv(f"WEBSITE_INTAKE_TOKEN_{other_venue}", "")
    supplied = request.headers.get("authorization", "")
    if len(secret) < 32 or secret == other_secret or not compare_digest(
        supplied.encode(), f"Bearer {secret}".encode(),
    ):
        return reply(403, "forbidden")
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        return reply(415, "invalid")
    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_BODY:
                return reply(413, "invalid")
            body.extend(chunk)
        data = Intake.model_validate_json(body)
        if mode == "synthetic" and (
            data.name != "Тест WEB-02" or data.comment or not phone_number(data.phone).startswith("+700000000")
        ):
            return reply(422, "synthetic_only")
    except (ValidationError, HTTPException, ClientDisconnect):
        return reply(422, "invalid")
    return await run_in_threadpool(save, venue, data)
