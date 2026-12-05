import os
from datetime import time
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking_models import VenueRecord
from app.bootstrap import main as bootstrap_owner
from app.db import Staff, engine
from app.main import app

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


def test_closure_preview_enforcement_and_reopening(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "701")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    venue_id = f"test-{uuid4().hex[:12]}"
    with Session(engine) as session, session.begin():
        session.add(Staff(telegram_id=702, role="waiter", active=True))
        session.add(VenueRecord(
            id=venue_id, name="Тест", timezone="Europe/Moscow", step=15,
            hours=[{"opens": "12:00", "closes": "02:00"}] * 7,
            digest_at=time(10), reminder_minutes=30,
        ))
    admin = TestClient(app)
    admin.cookies.set(SESSION_NAME, serializer().dumps(701))
    waiter = TestClient(app)
    waiter.cookies.set(SESSION_NAME, serializer().dumps(702))
    base = f"/api/v1/venues/{venue_id}"
    bookings, closures = base + "/reservations", base + "/closures"

    def fields(at: str, day: str = "2032-12-03") -> dict[str, object]:
        return {"date": day, "time": at, "name": "Тест", "phone": "+70000000123", "count": 2}

    near, inside = str(uuid4()), str(uuid4())
    assert waiter.post(bookings, json={"id": near, **fields("17:30")}).status_code == 201
    assert waiter.post(bookings, json={"id": inside, **fields("19:00")}).status_code == 201
    data = {
        "starts_at": "2032-12-03T18:00", "ends_at": "2032-12-04T01:00", "title": "Мероприятие",
    }
    assert waiter.post(closures + "/preview", json=data).status_code == 403
    assert waiter.post(closures, json=data).status_code == 403
    preview = admin.post(closures + "/preview", json=data)
    assert [(row["id"], row["minutes_before"]) for row in preview.json()] == [(near, 30), (inside, None)]
    assert admin.post(closures, json=data).status_code == 409
    assert waiter.patch(bookings + "/" + near, json={"version": 1, "status": "confirmed"}).status_code == 200
    assert admin.post(closures, json={**data, "acknowledged": [f"{near}:1", f"{inside}:1"]}).status_code == 409
    payload = {**data, "acknowledged": [f"{near}:2", f"{inside}:1"]}
    created = admin.post(closures, json=payload)
    assert created.status_code == 201, created.text
    closure_id = created.json()["id"]
    assert admin.post(closures, json=payload).status_code == 409
    assert waiter.get(closures + "?month=2032-12").json() == [created.json()]
    assert waiter.get("/api/v1/venues/beer-bar/closures?month=2032-12").json() == []

    assert waiter.post(bookings, json={"id": str(uuid4()), **fields("18:00")}).status_code == 409
    assert waiter.post(bookings, json={
        "id": str(uuid4()), **fields("00:30", "2032-12-04"),
    }).status_code == 409
    slots = waiter.get(base + "/slots?date=2032-12-04").json()
    assert "00:30" not in slots and "01:00" in slots
    assert waiter.patch(bookings + "/" + near, json={"version": 2, "fields": fields("18:30")}).status_code == 409
    assert waiter.patch(bookings + "/" + inside, json={"version": 1, "fields": fields("19:00")}).status_code == 200
    assert waiter.get(bookings + "/" + inside).status_code == 200

    path = closures + "/" + closure_id
    edited = admin.patch(path, json={**payload, "version": 1, "ends_at": "2032-12-04T00:00"})
    assert edited.status_code == 200, edited.text
    assert waiter.delete(path + "?version=2").status_code == 403
    assert admin.delete(path + "?version=2").status_code == 204
    assert "19:00" in waiter.get(base + "/slots?date=2032-12-03").json()
    history = admin.get(path + "/history").json()
    assert [event["action"] for event in history] == ["reopened", "updated", "created"]

    all_day = {
        "starts_at": "2032-12-05T00:00", "ends_at": "2032-12-06T00:00",
        "title": "Закрыто весь день", "all_day": True,
    }
    assert admin.post(closures, json=all_day).status_code == 201
    assert waiter.get(base + "/slots?date=2032-12-05").json() == []
