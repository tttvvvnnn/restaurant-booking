import os
from datetime import UTC, datetime, time, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking import BookingFields
from app.booking_models import VenueRecord
from app.db import Staff, engine
from app.main import app
from app.website_requests import WebsiteBookingRequest, create_website_booking_request


def test_website_requests_require_a_session() -> None:
    base = "/api/v1/venues/demo/website-requests"
    client = TestClient(app)
    assert client.get(base).status_code == 401
    assert client.get(f"{base}/{uuid4()}").status_code == 401


@pytest.fixture
def website_queue(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SESSION_SECRET", "synthetic-website-queue")
    venues = [f"website-{uuid4().hex[:12]}" for _ in range(2)]
    request_ids = [uuid4() for _ in range(3)]
    actors = [1_000_000_000_000 + int(uuid4().hex[:12], 16) for _ in range(3)]
    now = datetime.now(UTC)
    fields = BookingFields(
        date=(now + timedelta(days=3)).date(), time=time(18),
        name="Тестовый гость", phone="+70000000042", count=4, comment="У окна",
    )
    try:
        with Session(engine) as session, session.begin():
            for actor, (role, active) in zip(
                actors, (("waiter", True), ("admin", True), ("waiter", False)), strict=True,
            ):
                session.add(Staff(telegram_id=actor, role=role, active=active))
            for venue in venues:
                session.add(VenueRecord(
                    id=venue, name="Тестовое заведение", timezone="Europe/Moscow", step=15,
                    hours=[{"opens": "12:00", "closes": "00:00"}] * 7,
                    digest_at=time(10), reminder_minutes=30,
                ))
            session.flush()
            for venue, request_id in zip(
                [venues[0], venues[0], venues[1]], request_ids, strict=True,
            ):
                create_website_booking_request(session, venue, request_id, fields)
            # Equal timestamps enforce the documented UUID tie-break regardless of insertion order.
            for request_id in request_ids:
                session.get_one(WebsiteBookingRequest, request_id).created_at = now
        yield venues, request_ids, actors, fields
    finally:
        with Session(engine) as session, session.begin():
            session.execute(delete(WebsiteBookingRequest).where(
                WebsiteBookingRequest.id.in_(request_ids),
            ))
            session.execute(delete(VenueRecord).where(VenueRecord.id.in_(venues)))
            session.execute(delete(Staff).where(Staff.telegram_id.in_(actors)))


@pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)
def test_website_requests_are_staff_only_and_venue_scoped(website_queue) -> None:
    venues, request_ids, actors, fields = website_queue
    first = f"/api/v1/venues/{venues[0]}/website-requests"
    second = f"/api/v1/venues/{venues[1]}/website-requests"
    detail = f"{first}/{request_ids[0]}"
    client = TestClient(app)
    assert client.get(first).status_code == 401
    assert client.get(detail).status_code == 401
    client.cookies.set(SESSION_NAME, serializer().dumps(actors[2]))
    assert client.get(first).status_code == 403
    assert client.get(detail).status_code == 403

    client.cookies.set(SESSION_NAME, serializer().dumps(actors[0]))
    response = client.get(first)
    assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
    ordered = sorted(str(request_id) for request_id in request_ids[:2])
    assert [row["id"] for row in response.json()] == ordered
    assert [row["id"] for row in client.get(first, params={"limit": 1, "offset": 1}).json()] == (
        ordered[1:]
    )
    assert client.get(first, params={"limit": 101}).status_code == 422
    assert client.get(first, params={"offset": 10_001}).status_code == 422
    for entry in response.json():
        assert set(entry) == {"id", "venue_id", "date", "time", "count", "created_at"}
        assert (entry["venue_id"], entry["date"], entry["time"], entry["count"]) == (
            venues[0], fields.date.isoformat(), fields.time.isoformat(), fields.count,
        )

    response = client.get(detail)
    assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
    body = response.json()
    assert (body["name"], body["phone"], body["comment"]) == (
        fields.name, fields.phone, fields.comment,
    )
    assert client.get(f"{second}/{request_ids[0]}").status_code == 404
    assert client.get(f"{first}/{request_ids[2]}").status_code == 404

    client.cookies.set(SESSION_NAME, serializer().dumps(actors[1]))
    assert [entry["id"] for entry in client.get(second).json()] == [str(request_ids[2])]
