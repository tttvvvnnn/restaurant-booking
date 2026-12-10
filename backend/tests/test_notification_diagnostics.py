import asyncio
import logging
import os
from datetime import UTC, datetime, time, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from aiogram import Bot
from aiogram.exceptions import (
    TelegramBadRequest,
    TelegramForbiddenError,
    TelegramNetworkError,
    TelegramRetryAfter,
)
from aiogram.methods import SendMessage
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.booking_models import NotificationJob, VenueRecord
from app.db import engine
from app.main import app
from app.notification_diagnostics import report, venue_queue
from app.notification_health import save_progress, start_worker
from app.notifications import error_category, process, run_cycle

pytestmark = pytest.mark.skipif(os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires PostgreSQL")
API = {"live": "ok", "ready": "ok"}


def new_venue() -> str:
    identity = f"diag-{uuid4().hex[:12]}"
    with Session(engine) as session, session.begin():
        session.add(VenueRecord(id=identity, name="private-venue-name", timezone="UTC", hours=[None] * 7,
                                step=15, chat_id=-10052840, digest_at=time(0), reminder_minutes=30))
    return identity


def digest_job(venue: str, now: datetime, **kwargs) -> NotificationJob:
    return NotificationJob(**{
        "key": uuid4().hex, "venue_id": venue, "digest_date": now.date(), "due_at": now,
        "attempts": 0, "finished": False, **kwargs,
    })


def test_heartbeat_progress_and_database_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    now = datetime.now(UTC)
    instance = uuid4()
    start_worker(instance, now - timedelta(seconds=350))
    save_progress(instance, now - timedelta(seconds=250), "idle", cycled=True)
    assert report(API, now, True)["worker"]["state"] == "stopped"
    save_progress(instance, now - timedelta(seconds=120), "processing")
    assert report(API, now, True)["worker"]["state"] == "stalled"
    save_progress(instance, now - timedelta(seconds=20), "processing")
    data = report(API, now, True)["worker"]
    assert data["state"] == "processing" and data["last_cycle_at"] < now - timedelta(seconds=120)
    assert report(API, now, False)["worker"]["state"] == "not_configured"
    save_progress(instance, now - timedelta(seconds=121), "bad_token")
    assert report(API, now, True)["worker"]["state"] == "bad_token"
    monkeypatch.setattr("app.notifications.candidates", lambda _: [])
    monkeypatch.setattr("app.notifications.schedule_digests", lambda _: None)
    bot = Mock(spec=Bot, send_message=AsyncMock())
    asyncio.run(run_cycle(bot, "synthetic_bot", instance))
    bot.send_message.assert_not_awaited()
    data = report(API, datetime.now(UTC), True)["worker"]
    assert data["state"] == "idle" and data["last_cycle_at"] > now
    with monkeypatch.context() as context:
        context.setattr("app.notification_diagnostics.Session", Mock(
            side_effect=OperationalError("SECRET_DATABASE_URL", None, OSError()),
        ))
        failure = report(API, now, True)
        assert failure["postgres"] == "unavailable" and "SECRET_DATABASE_URL" not in repr(failure)


def test_queue_respects_actual_schedule_rate_limits_and_switches() -> None:
    now = datetime(2040, 3, 5, 12, 0, tzinfo=UTC)
    venue_id = new_venue()
    with Session(engine) as session, session.begin():
        venue = session.get_one(VenueRecord, venue_id)
        venue.digest_at = time(11, 55)
        assert venue_queue(session, venue, now).pending == 0
        session.add_all([
            digest_job(venue_id, now, due_at=now + timedelta(seconds=20), attempts=3, last_error="timeout"),
            digest_job(venue_id, now, retry_until=now + timedelta(minutes=2), last_error="rate_limit"),
            digest_job(venue_id, now, claim_until=now + timedelta(seconds=30)),
            digest_job(venue_id, now, last_error="forbidden"),
            digest_job(venue_id, now, finished=True),
            digest_job(venue_id, now, digest_date=now.date() - timedelta(days=1)),
            digest_job(venue_id, now, event_kind="changed"),  # no matching reservation
            digest_job(venue_id, now, digest_date=None),  # no matching reminder
        ])
        session.flush()
        queue = venue_queue(session, venue, now)
        assert (queue.pending, queue.ready, queue.processing) == (4, 1, 1)
        assert (queue.repeated_errors, queue.overdue, queue.oldest_seconds) == (1, 3, 300)
        assert (queue.rate_limited, queue.needs_attention) == (1, 1)
        venue.digest_at = time(12, 30)
        assert venue_queue(session, venue, now).overdue == 0
        venue.booking_notifications = {"digest": False, "reminder": False}
        assert venue_queue(session, venue, now).pending == 0
        venue.chat_id = None
        assert not venue_queue(session, venue, now).chat_configured


def test_delivery_warnings_recovery_and_api_isolation(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="app.notifications")
    venue = new_venue()
    now = datetime.now(UTC)
    worker = uuid4()
    start_worker(worker, now)
    with Session(engine) as session, session.begin():
        job = digest_job(venue, now, digest_chunks=["private-message"], digest_chat_id=-10052840)
        key = job.key
        session.add(job)
    method = SendMessage(chat_id=-10052840, text="private-message")
    assert error_category(TelegramNetworkError(method=method, message="private-network")) == "network"
    assert error_category(TelegramBadRequest(method=method, message="private-bad-request")) == "bad_request"
    bot = Mock(spec=Bot, send_message=AsyncMock(side_effect=[
        TimeoutError("private-timeout"),
        TimeoutError("private-timeout"),
        TimeoutError("private-timeout"),
        TelegramRetryAfter(method=method, message="private-rate", retry_after=500),
        TelegramForbiddenError(method=method, message="private-forbidden"),
        SimpleNamespace(message_id=821),
    ]))
    for attempt in range(6):
        fixed = datetime.now(UTC)
        with Session(engine) as session, session.begin():
            job = session.get_one(NotificationJob, key)
            job.due_at = fixed - timedelta(seconds=1)
            job.retry_until = None
        asyncio.run(process(bot, "synthetic_bot", key, venue, worker))
        with Session(engine) as session:
            job = session.get_one(NotificationJob, key)
            assert job.attempts == (attempt + 1 if attempt < 5 else 0)
            if attempt == 3:
                assert job.retry_until >= fixed + timedelta(seconds=500)
            if attempt == 4:
                assert job.last_error == "forbidden"
                assert TestClient(app).get("/api/health/ready").status_code == 200
            if attempt == 5:
                assert job.finished and job.last_error is None
    assert caplog.text.count('"category": "timeout"') == 2  # first error and threshold
    assert '"attempts": 3' in caplog.text and '"event": "delivery_recovered"' in caplog.text
    assert "private-" not in caplog.text and "10052840" not in caplog.text
    data = report(API, datetime.now(UTC), True)["worker"]
    assert data["last_delivery_at"] >= now
