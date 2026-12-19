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
from app.notification_messages import day_label
from app.notifications import process
from app.website_requests import (
    WebsiteBookingRequest,
    create_website_booking_request,
    website_reminder_key,
    working_due,
)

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
                hours=[{"opens": "00:00", "closes": "00:00"}] * 7,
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
        assert {job.key for job in jobs} == {key, f"website_reminder:{request_id}:1"}
        job = session.get_one(NotificationJob, key)
        assert job.website_request_id == request_id and job.event_kind == "website_request"
        assert job.reservation_id is None and job.event_text is None
        assert job.due_at == job.planned_at == request.created_at
        venue = session.get_one(VenueRecord, venue_id)
        assert venue_queue(session, venue, datetime.now(UTC)).pending == 2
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
            "<b>📩 Новая заявка с сайта</b>", "", "Тест &amp; Бар", "",
            f"📅 {day_label(fields.date)}", f"🕒 {fields.time:%H:%M}", "👥 4 гостя",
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


def test_working_minutes_across_shifts_and_overnight() -> None:
    monday = datetime(2030, 1, 7, tzinfo=UTC)
    venue = VenueRecord(timezone="UTC", hours=[
        {"opens": "18:00", "closes": "00:00"}, {"opens": "12:00", "closes": "23:00"},
        {"opens": "20:00", "closes": "02:00"}, None, None, None, None,
    ])
    assert working_due(venue, monday + timedelta(hours=23, minutes=55), 15) == monday + timedelta(
        days=1, hours=12, minutes=10,
    )
    assert working_due(venue, monday + timedelta(days=1, hours=2), 0) == monday + timedelta(days=1, hours=12)
    assert working_due(venue, monday + timedelta(days=3, hours=1, minutes=50), 0) == monday + timedelta(
        days=3, hours=1, minutes=50,
    )
    assert working_due(venue, monday + timedelta(days=3, hours=1, minutes=50), 15) == monday + timedelta(
        days=7, hours=18, minutes=5,
    )
    venue.hours = [None] * 7
    assert working_due(venue, monday, 15) is None


@pytest.mark.parametrize("disabled", ("website_request", "website_reminder"))
def test_independent_website_switches(alert_fixture, disabled) -> None:
    venue, _, fields = alert_fixture
    request_id = uuid4()
    with Session(engine) as session, session.begin():
        session.get_one(VenueRecord, venue).booking_notifications = {disabled: False}
        create_website_booking_request(session, venue, request_id, fields, notify_staff=True)
        jobs = list(session.scalars(select(NotificationJob).where(NotificationJob.website_request_id == request_id)))
        assert {job.event_kind for job in jobs} == {"website_request", "website_reminder"} - {disabled}


def test_reminder_uses_latest_active_data_and_sends_once(alert_fixture) -> None:
    venue, _, fields = alert_fixture
    request_id = uuid4()
    with Session(engine) as session, session.begin():
        create_website_booking_request(session, venue, request_id, fields, notify_staff=True)
        row = session.get_one(WebsiteBookingRequest, request_id)
        row.cycle_at -= timedelta(minutes=16)
        row.count = 5
        row.status = "unreachable"
        job = session.get_one(NotificationJob, website_reminder_key(request_id, 1))
        job.due_at = datetime.now(UTC)
        key = job.key
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(return_value=SimpleNamespace(message_id=7))
    asyncio.run(process(telegram, "synthetic_bot", key, venue))
    asyncio.run(process(telegram, "synthetic_bot", key, venue))
    telegram.send_message.assert_awaited_once()
    content = telegram.send_message.call_args.args[1]
    assert "⏳ Заявка ожидает обработки" in content and "5 гостей" in content and "15 минут" in content
    assert fields.name not in content and fields.phone not in content and fields.comment not in content


def test_night_intake_persists_opening_and_working_minute_deadlines(alert_fixture, monkeypatch) -> None:
    from app import website_requests

    venue, _, fields = alert_fixture
    monday = datetime(2030, 1, 7, tzinfo=UTC)
    received = monday + timedelta(hours=23, minutes=55)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return received.astimezone(tz)

    monkeypatch.setattr(website_requests, "datetime", Clock)
    with Session(engine) as session, session.begin():
        session.get_one(VenueRecord, venue).hours = [
            {"opens": "18:00", "closes": "00:00"}, {"opens": "12:00", "closes": "23:00"},
        ] + [None] * 5
        visit = fields.model_copy(update={"date": (monday + timedelta(days=1)).date()})
        before_close = uuid4()
        create_website_booking_request(session, venue, before_close, visit, notify_staff=True)
        assert session.get_one(NotificationJob, f"website_request:{before_close}").due_at == received
        assert session.get_one(NotificationJob, website_reminder_key(before_close, 1)).due_at == (
            monday + timedelta(days=1, hours=12, minutes=10)
        )
        received = monday + timedelta(days=1, hours=2)
        night = uuid4()
        create_website_booking_request(session, venue, night, visit, notify_staff=True)
        assert session.get_one(NotificationJob, f"website_request:{night}").due_at == (
            monday + timedelta(days=1, hours=12)
        )
        assert session.get_one(NotificationJob, website_reminder_key(night, 1)).due_at == (
            monday + timedelta(days=1, hours=12, minutes=15)
        )
