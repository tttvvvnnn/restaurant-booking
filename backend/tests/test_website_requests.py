import os
from datetime import UTC, datetime, time, timedelta
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.booking import BookingFields, day_entries
from app.booking_models import BookingClosure, NotificationJob, VenueRecord
from app.db import engine
from app.website_requests import WebsiteBookingRequest, create_website_booking_request

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


@pytest.fixture
def website_intake():
    with Session(engine) as session:
        venue = VenueRecord(
            id=f"website-{uuid4().hex[:12]}",
            name="Тестовое заведение",
            timezone="UTC",
            step=15,
            hours=[{"opens": "12:00", "closes": "00:00"}] * 7,
            digest_at=time(10),
            reminder_minutes=30,
            booking_notifications={"created": True},
        )
        session.add(venue)
        session.flush()
        fields = BookingFields(
            date=(datetime.now(UTC) + timedelta(days=3)).date(), time=time(18),
            name=" Тестовый гость ", phone="8 000 000-00-42", count=4,
        )
        yield session, venue, fields


def test_website_request_is_separate_from_calendar_and_idempotent(website_intake) -> None:
    session, venue, fields = website_intake
    request_id = uuid4()
    assert create_website_booking_request(session, venue.id, request_id, fields) == request_id
    saved = session.get_one(WebsiteBookingRequest, request_id)
    assert (saved.name, saved.phone, saved.count) == ("Тестовый гость", "+70000000042", 4)
    equivalent = fields.model_copy(update={"phone": "+70000000042"})
    assert create_website_booking_request(session, venue.id, request_id, equivalent) == request_id
    starts_at = datetime.combine(fields.date, fields.time, UTC)
    session.add(BookingClosure(
        id=uuid4(), venue_id=venue.id, starts_at=starts_at,
        ends_at=starts_at + timedelta(hours=1),
        title="Тестовое закрытие", comment="", all_day=False, version=1, active=True,
    ))
    assert create_website_booking_request(session, venue.id, request_id, equivalent) == request_id
    changed = fields.model_copy(update={"count": 5})
    with pytest.raises(HTTPException) as error:
        create_website_booking_request(session, venue.id, request_id, changed)
    assert error.value.status_code == 409
    assert list(session.scalars(select(WebsiteBookingRequest.id).where(
        WebsiteBookingRequest.venue_id == venue.id,
    ))) == [request_id]
    assert day_entries(session, venue, fields.date) == []
    assert session.scalar(select(NotificationJob.key).where(
        NotificationJob.venue_id == venue.id,
    )) is None


def test_new_website_request_rejects_closed_time(website_intake) -> None:
    session, venue, fields = website_intake
    starts_at = datetime.combine(fields.date, fields.time, UTC)
    session.add(BookingClosure(
        id=uuid4(), venue_id=venue.id, starts_at=starts_at,
        ends_at=starts_at + timedelta(hours=1),
        title="Тестовое закрытие", comment="", all_day=False, version=1, active=True,
    ))
    request_id = uuid4()
    with pytest.raises(HTTPException) as error:
        create_website_booking_request(session, venue.id, request_id, fields)
    assert error.value.status_code == 409
    assert session.get(WebsiteBookingRequest, request_id) is None
