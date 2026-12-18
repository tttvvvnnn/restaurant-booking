"""Read and confirm website requests through the existing staff session."""

from datetime import UTC, date, datetime, time
from typing import Annotated
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import Employee
from app.booking import (
    BookingEntry,
    BookingFields,
    ConflictDetail,
    insert_booking,
    serialize,
    venue_in,
)
from app.booking_models import Reservation, VenueRecord
from app.db import engine
from app.website_requests import WebsiteBookingRequest

router = APIRouter(prefix="/api/v1/venues/{venue_id}/website-requests")


class WebsiteRequestSummary(BaseModel):
    id: UUID
    venue_id: str
    date: date
    time: time
    count: int
    created_at: datetime


class WebsiteRequestDetail(WebsiteRequestSummary):
    name: str
    phone: str
    comment: str


def summarize(venue: VenueRecord, row: WebsiteBookingRequest) -> WebsiteRequestSummary:
    starts_at = row.starts_at.astimezone(ZoneInfo(venue.timezone))
    return WebsiteRequestSummary(
        id=row.id, venue_id=row.venue_id, date=starts_at.date(), time=starts_at.time(),
        count=row.count, created_at=row.created_at,
    )


@router.get("")
def website_request_queue(
    venue_id: str, actor: Employee, response: Response,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=10_000)] = 0,
) -> list[WebsiteRequestSummary]:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        rows = session.scalars(select(WebsiteBookingRequest).where(
            WebsiteBookingRequest.venue_id == venue.id,
            WebsiteBookingRequest.reservation_id.is_(None),
        ).order_by(WebsiteBookingRequest.created_at, WebsiteBookingRequest.id)
            .offset(offset).limit(limit))
        return [summarize(venue, row) for row in rows]


@router.get("/{request_id}")
def website_request_detail(
    venue_id: str, request_id: UUID, actor: Employee, response: Response,
) -> WebsiteRequestDetail:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        row = session.scalar(select(WebsiteBookingRequest).where(
            WebsiteBookingRequest.venue_id == venue.id,
            WebsiteBookingRequest.id == request_id,
            WebsiteBookingRequest.reservation_id.is_(None),
        ))
        if row is None:
            raise HTTPException(404, "Заявка не найдена")
        summary = summarize(venue, row)
        return WebsiteRequestDetail(
            **summary.model_dump(), name=row.name, phone=row.phone, comment=row.comment,
        )


@router.post("/{request_id}/confirm", responses={
    409: {"model": ConflictDetail, "description": "Closed period or unavailable linked booking"},
})
def confirm_website_request(
    venue_id: str, request_id: UUID, actor: Employee, response: Response,
) -> BookingEntry:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session, session.begin():
        # Same order as staff booking/schedule mutations: venue before request.
        venue = venue_in(session, venue_id, lock=True)
        row = session.scalar(select(WebsiteBookingRequest).where(
            WebsiteBookingRequest.venue_id == venue.id, WebsiteBookingRequest.id == request_id,
        ).with_for_update())
        if row is None:
            raise HTTPException(404, "Заявка не найдена")
        if row.reservation_id is not None:
            booking = session.get(Reservation, row.reservation_id)
            if booking is None or booking.venue_id != venue.id or booking.deleted:
                raise HTTPException(409, "Бронь по этой заявке недоступна")
            return serialize(venue, booking)

        zone = ZoneInfo(venue.timezone)
        local = row.starts_at.astimezone(zone)
        local_time = local.time()
        roundtrip = datetime.combine(local.date(), local_time, zone)
        first_offset = roundtrip.replace(fold=0).utcoffset()
        second_offset = roundtrip.replace(fold=1).utcoffset()
        if (
            row.starts_at <= datetime.now(UTC)
            or first_offset != second_offset
            or roundtrip.astimezone(UTC) != row.starts_at
        ):
            raise HTTPException(422, "Выберите доступное время заведения")
        data = BookingFields(
            date=local.date(), time=local_time, name=row.name, phone=row.phone,
            count=row.count, comment=row.comment,
        )
        # insert_booking rechecks the current schedule and closures before insertion.
        entry = insert_booking(session, venue, uuid4(), data, actor, status="confirmed")
        row.reservation_id = entry.id
        return entry
