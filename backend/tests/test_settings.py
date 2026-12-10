import os
from datetime import time
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking_models import NotificationJob, VenueRecord
from app.db import Staff, engine
from app.main import app

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


def test_settings_versions_protect_two_administrators(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SESSION_SECRET", "synthetic-settings-test")
    actor_ids = (88201, 88202, 88203)
    venue_ids = [f"test-{uuid4().hex[:12]}" for _ in range(2)]
    with Session(engine) as db, db.begin():
        for actor, role in zip(actor_ids, ("admin", "admin", "waiter"), strict=True):
            if db.get(Staff, actor) is None:
                db.add(Staff(telegram_id=actor, role=role, active=True))
        for venue_id in venue_ids:
            db.add(VenueRecord(
                id=venue_id, name="Тест", timezone="Europe/Moscow", step=15,
                hours=[{"opens": "12:00", "closes": "00:00"}] * 7,
                digest_at=time(10), reminder_minutes=30, chat_id=-10001,
                booking_notifications={"created": True},
            ))

    def client(actor: int) -> TestClient:
        result = TestClient(app)
        result.cookies.set(SESSION_NAME, serializer().dumps(actor))
        return result

    admin_a, admin_b, waiter = map(client, actor_ids)
    venue_path = f"/api/v1/venues/{venue_ids[0]}"
    settings_path = venue_path + "/settings"
    other_path = f"/api/v1/venues/{venue_ids[1]}/settings"

    first = admin_a.get(settings_path).json()
    stale = admin_b.get(settings_path).json()
    assert first == stale and first["version"] == 1
    assert waiter.get(settings_path).status_code == 403
    assert waiter.patch(settings_path, json=first).status_code == 403
    assert admin_a.patch(settings_path, json=first).json() == first

    booking = admin_a.post(venue_path + "/reservations", json={
        "id": str(uuid4()), "date": "2038-12-03", "time": "18:30",
        "name": "Тестовый гость", "phone": "+70000000001", "count": 4,
    })
    assert booking.status_code == 201

    changed = admin_a.patch(settings_path, json={**first, "reminder_minutes": 60}).json()
    assert changed["version"] == 2

    def jobs() -> list[tuple]:
        with Session(engine) as db:
            return [tuple(row) for row in db.execute(select(
                NotificationJob.key, NotificationJob.due_at, NotificationJob.finished,
            ).where(NotificationJob.venue_id == venue_ids[0]).order_by(NotificationJob.key))]

    before = jobs()
    assert len(before) == 2
    rejected = admin_b.patch(settings_path, json={
        **stale, "digest_at": "11:00", "booking_notifications": {"created": False},
    })
    assert rejected.status_code == 409
    assert rejected.headers["X-Booking-Error"] == "settings_version_conflict"
    assert jobs() == before
    assert admin_b.get(settings_path).json() == changed

    confirmed = admin_b.patch(settings_path, json={**changed, "digest_at": "11:00"}).json()
    assert confirmed["version"] == 3
    assert confirmed["digest_at"] == "11:00" and confirmed["reminder_minutes"] == 60
    assert jobs() == before
    assert admin_a.get(other_path).json()["version"] == 1
