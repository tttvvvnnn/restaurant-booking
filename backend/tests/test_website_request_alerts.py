import asyncio
import os
from datetime import UTC, datetime, time, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from aiogram import Bot
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.booking import BookingFields, insert_booking
from app.booking_models import AuditEvent, NotificationJob, Reservation, VenueRecord
from app.db import Staff, engine
from app.notification_diagnostics import venue_queue
from app.notifications import process
from app.website_requests import WebsiteBookingRequest, create_website_booking_request

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


@pytest.fixture
def alert_fixture():
    venue_id = f"site-alert-{uuid4().hex[:12]}"
    actor = 1_000_000_000_000 + int(uuid4().hex[:12], 16)
    fields = BookingFields(
        date=(datetime.now(UTC) + timedelta(days=3)).date(), time=time(18),
        name="Синтетический гость", phone="+70000000042", count=4,
        comment="Синтетический комментарий",
    )
    try:
        with Session(engine) as session, session.begin():
            session.add(Staff(telegram_id=actor, role="waiter", active=True))
            session.add(VenueRecord(
                id=venue_id, name="Тест & Бар", timezone="UTC", step=15,
                hours=[{"opens": "12:00", "closes": "00:00"}] * 7,
                digest_at=time(10), reminder_minutes=30, chat_id=-10001,
            ))
        yield venue_id, actor, fields
    finally:
        with Session(engine) as session, session.begin():
            bookings = select(Reservation.id).where(Reservation.venue_id == venue_id)
            session.execute(delete(NotificationJob).where(NotificationJob.venue_id == venue_id))
            session.execute(delete(WebsiteBookingRequest).where(
                WebsiteBookingRequest.venue_id == venue_id,
            ))
            session.execute(delete(AuditEvent).where(AuditEvent.reservation_id.in_(bookings)))
            session.execute(delete(Reservation).where(Reservation.venue_id == venue_id))
            session.execute(delete(VenueRecord).where(VenueRecord.id == venue_id))
            session.execute(delete(Staff).where(Staff.telegram_id == actor))


def test_website_alert_enqueue_and_worker_retry_keep_one_job(alert_fixture) -> None:
    venue_id, _, fields = alert_fixture
    silent, request_id, rolled_back = uuid4(), uuid4(), uuid4()
    key = f"website_request:{request_id}"
    with Session(engine) as session:
        create_website_booking_request(session, venue_id, rolled_back, fields, notify_staff=True)
        session.rollback()
    with Session(engine) as session, session.begin():
        assert session.get(WebsiteBookingRequest, rolled_back) is None
        assert session.get(NotificationJob, f"website_request:{rolled_back}") is None
        create_website_booking_request(session, venue_id, silent, fields)
        create_website_booking_request(session, venue_id, silent, fields, notify_staff=True)
        assert create_website_booking_request(
            session, venue_id, request_id, fields, notify_staff=True,
        ) == request_id
    with Session(engine) as session, session.begin():
        assert create_website_booking_request(
            session, venue_id, request_id, fields, notify_staff=True,
        ) == request_id
        request = session.get_one(WebsiteBookingRequest, request_id)
        jobs = list(session.scalars(select(NotificationJob).where(
            NotificationJob.venue_id == venue_id,
        )))
        assert [job.key for job in jobs] == [key]
        job = jobs[0]
        assert job.website_request_id == request_id and job.event_kind == "website_request"
        assert job.reservation_id is None and job.event_text is None
        assert job.due_at == job.planned_at == request.created_at
        venue = session.get_one(VenueRecord, venue_id)
        assert venue_queue(session, venue, datetime.now(UTC)).pending == 1
        venue.chat_id = -10002

    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(side_effect=[TimeoutError(), SimpleNamespace(message_id=7)])
    asyncio.run(process(telegram, "synthetic_bot", key, venue_id))
    with Session(engine) as session, session.begin():
        job = session.get_one(NotificationJob, key)
        assert not job.finished and job.attempts == 1 and job.sent_messages is None
        job.due_at = datetime.now(UTC)
    asyncio.run(process(telegram, "synthetic_bot", key, venue_id))
    asyncio.run(process(telegram, "synthetic_bot", key, venue_id))
    assert telegram.send_message.await_count == 2  # one transport retry, still one queued job
    for call in telegram.send_message.await_args_list:
        chat_id, text = call.args
        assert chat_id == -10002
        assert text.splitlines() == [
            "<b>Новая заявка с сайта</b>", "Тест &amp; Бар",
            f"{fields.date:%d.%m.%Y} {fields.time:%H:%M}", "4 гостя",
        ]
        markup = call.kwargs["reply_markup"]
        assert len(markup.inline_keyboard) == len(markup.inline_keyboard[0]) == 1
        button = markup.inline_keyboard[0][0]
        assert button.callback_data is None
        assert button.url == f"https://t.me/synthetic_bot?startapp=request_{venue_id}_{request_id}"
    with Session(engine) as session:
        job = session.get_one(NotificationJob, key)
        assert job.finished and job.sent_messages == [{"chat_id": -10002, "message_id": 7}]


@pytest.mark.parametrize("reason", ["confirmed", "expired", "missing"])
def test_worker_ignores_requests_that_are_no_longer_pending(alert_fixture, reason) -> None:
    venue_id, actor, fields = alert_fixture
    request_id = uuid4()
    key = f"website_request:{request_id}"
    with Session(engine) as session, session.begin():
        create_website_booking_request(session, venue_id, request_id, fields, notify_staff=True)
        row = session.get_one(WebsiteBookingRequest, request_id)
        if reason == "confirmed":
            venue = session.get_one(VenueRecord, venue_id)
            row.reservation_id = insert_booking(
                session, venue, uuid4(), fields, actor, status="confirmed",
            ).id
        elif reason == "expired":
            row.starts_at = datetime.now(UTC) - timedelta(minutes=1)
        else:
            # Defensive handling of missing linkage; an actual dangling FK is disallowed.
            session.get_one(NotificationJob, key).website_request_id = None
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock()
    asyncio.run(process(telegram, "synthetic_bot", key, venue_id))
    telegram.send_message.assert_not_awaited()
    with Session(engine) as session:
        assert session.get_one(NotificationJob, key).finished
