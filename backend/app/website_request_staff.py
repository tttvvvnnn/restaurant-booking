"""Read the website request queue through the existing staff session."""

from datetime import date, datetime, time
from typing import Annotated
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import Employee
from app.booking import venue_in
from app.booking_models import VenueRecord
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
            WebsiteBookingRequest.venue_id == venue.id, WebsiteBookingRequest.id == request_id,
        ))
        if row is None:
            raise HTTPException(404, "Заявка не найдена")
        summary = summarize(venue, row)
        return WebsiteRequestDetail(
            **summary.model_dump(), name=row.name, phone=row.phone, comment=row.comment,
        )
