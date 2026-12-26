import os
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app import desktop_events, desktop_insights
from app.booking_models import AuditEvent, Reservation, VenueRecord
from app.db import Staff, engine
from app.main import app

NOW = datetime(2026, 12, 26, 13, tzinfo=UTC)
ROOT = "/api/v1/desktop"


def test_periods_use_venue_local_date():
    venue = SimpleNamespace(timezone="Europe/Moscow")
    now = datetime(2026, 12, 31, 22, tzinfo=UTC)
    assert desktop_insights.window(venue, "today", now, None, None) == (date(2027, 1, 1),) * 2
    assert desktop_insights.window(venue, "last_month", now, None, None) == (
        date(2026, 12, 1), date(2026, 12, 31),
    )
    assert desktop_insights.mean(0, 0) is None


@pytest.mark.skipif(os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL")
def test_desktop_projections(monkeypatch):
    first, second = "insights-test-a", "insights-test-b"
    identity = SimpleNamespace(telegram_id=969901, role="admin")
    with engine.connect() as connection:
        transaction = connection.begin()
        try:
            def session_factory(_engine):
                return Session(connection, join_transaction_mode="create_savepoint")

            monkeypatch.setattr(desktop_insights, "Session", session_factory)
            monkeypatch.setattr(desktop_events, "Session", session_factory)
            monkeypatch.setattr(desktop_insights, "desktop_actor", lambda *args: (identity, None, "", NOW))
            with session_factory(engine) as db, db.begin():
                db.add(Staff(telegram_id=identity.telegram_id, role="admin", active=True))
                for venue in (first, second):
                    db.add(VenueRecord(
                        id=venue, name=venue, timezone="Europe/Moscow", hours=[None] * 7,
                        step=30, digest_at=NOW.time(), reminder_minutes=60,
                    ))
                db.flush()
                phone = "+79990000001"
                entries = [
                    (first, NOW - timedelta(days=7), "arrived", phone),
                    (first, NOW, "confirmed", phone),
                    (first, NOW + timedelta(hours=5), "cancelled", "+79990000002"),
                    (first, NOW + timedelta(hours=6), "arrived", "+79990000003"),
                    (second, NOW, "no_show", phone),
                ]
                for venue, at, status, guest in entries:
                    row = Reservation(
                        id=uuid4(), venue_id=venue, starts_at=at, name="Приватное имя", phone=guest,
                        count=3, comment="Приватный комментарий", status=status, created_by=identity.telegram_id,
                        created_at=at - timedelta(days=1), version=1, schedule_version=1, deleted=False,
                    )
                    db.add(row)
                    db.flush()
                    db.add(AuditEvent(
                        reservation_id=row.id, actor=identity.telegram_id, occurred_at=NOW - timedelta(minutes=5),
                        action="created", before={}, after={"phone": guest, "comment": row.comment},
                    ))
            client = TestClient(app)
            report = client.get(ROOT + "/analytics", params={
                "venues": first, "period": "today", "compare": "true",
            }).json()[0]
            assert report["data"]["metrics"]["planned"] == 2
            assert report["data"]["metrics"]["created"] == 0
            assert report["data"]["metrics"]["cancelled"] == 1
            assert report["data"]["metrics"]["arrived"] == 0
            assert report["data"]["metrics"]["no_show"] == 0
            assert report["previous"]["metrics"]["planned"] == 0
            assert report["previous"]["metrics"]["party"] is None
            guests = client.get(ROOT + "/analytics", params={
                "venues": first, "period": "today", "view": "guests",
            }).json()[0]["data"]
            assert (guests["unique"], guests["repeat"], guests["interval"]) == (2, 1, 7)
            assert client.get(ROOT + "/overview", params={"venues": first}).json()["metrics"]["planned"] == 2
            params = {"venues": first}
            journal = client.get(ROOT + "/audit", params=params)
            assert len(journal.json()["entries"]) == 4
            assert "79990000001" not in journal.text and "Приватный" not in journal.text
            feed = client.get(ROOT + "/notifications", params=params).json()
            assert feed["unread"] == 4
            assert len({entry["key"] for entry in feed["entries"]}) == 4
            for _ in range(2):
                response = client.post(ROOT + "/notifications/read", params=params | {"key": feed["entries"][0]["key"]})
                assert response.status_code == 204
            assert client.get(ROOT + "/notifications", params=params).json()["unread"] == 3
            identity.telegram_id, identity.role = 969902, "waiter"
            assert client.get(ROOT + "/notifications", params=params).json()["unread"] == 4
            assert client.get(ROOT + "/analytics", params=params).status_code == 403
            assert client.get(ROOT + "/audit", params=params).status_code == 403
            assert client.get(ROOT + "/overview", params=params).status_code == 200
            assert client.get(ROOT + "/notifications", params={"venues": first + "," + second}).status_code == 403
        finally:
            transaction.rollback()

