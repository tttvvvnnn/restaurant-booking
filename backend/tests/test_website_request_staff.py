import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, time, timedelta
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking import BookingFields
from app.booking_models import AuditEvent, BookingClosure, NotificationJob, Reservation, VenueRecord
from app.db import Staff, engine
from app.main import app
from app.website_requests import WebsiteBookingRequest, create_website_booking_request


def test_website_requests_require_a_session() -> None:
    base = "/api/v1/venues/demo/website-requests"
    client = TestClient(app)
    assert client.get(base).status_code == 401
    assert client.get(f"{base}/{uuid4()}").status_code == 401
    assert client.post(f"{base}/{uuid4()}/confirm").status_code == 401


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
                    digest_at=time(10), reminder_minutes=30, chat_id=-1,
                    booking_notifications={"created": True, "confirmed": True},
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
            bookings = select(Reservation.id).where(Reservation.venue_id.in_(venues))
            session.execute(delete(AuditEvent).where(AuditEvent.reservation_id.in_(bookings)))
            session.execute(delete(NotificationJob).where(NotificationJob.venue_id.in_(venues)))
            session.execute(delete(Reservation).where(Reservation.venue_id.in_(venues)))
            session.execute(delete(BookingClosure).where(BookingClosure.venue_id.in_(venues)))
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


@pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)
def test_website_request_confirmation_is_atomic_and_replays_for_both_staff(website_queue) -> None:
    venues, request_ids, actors, fields = website_queue
    venue, request_id = venues[0], request_ids[0]
    base = f"/api/v1/venues/{venue}/website-requests"
    url = f"{base}/{request_id}/confirm"
    client = TestClient(app)
    client.cookies.set(SESSION_NAME, serializer().dumps(actors[2]))
    assert client.post(url).status_code == 403
    client.cookies.set(SESSION_NAME, serializer().dumps(actors[0]))
    assert client.post(f"{base}/{request_ids[2]}/confirm").status_code == 404

    synchronized = Barrier(2, timeout=5)

    def confirm(actor: int):
        c = TestClient(app)
        c.cookies.set(SESSION_NAME, serializer().dumps(actor))
        synchronized.wait()
        return c.post(url)

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = list(pool.map(confirm, actors[:2]))
    assert a.status_code == b.status_code == 200
    assert a.headers["Cache-Control"] == b.headers["Cache-Control"] == "no-store"
    result = a.json()
    assert result == b.json()
    assert (result["status"], result["version"], result["count"]) == ("confirmed", 1, fields.count)
    assert (result["name"], result["phone"], result["comment"]) == (
        fields.name, fields.phone, fields.comment,
    )
    assert [row["id"] for row in client.get(base).json()] == [str(request_ids[1])]
    assert client.get(f"{base}/{request_id}").status_code == 404
    booking_id = UUID(result["id"])
    with Session(engine) as session:
        source = session.get_one(WebsiteBookingRequest, request_id)
        assert source.reservation_id == booking_id
        bookings = list(session.scalars(select(Reservation).where(Reservation.venue_id == venue)))
        assert [booking.id for booking in bookings] == [booking_id]
        events = list(session.scalars(select(AuditEvent).where(
            AuditEvent.reservation_id == booking_id,
        )))
        assert len(events) == 1 and events[0].action == "created"
        assert events[0].actor in actors[:2] and events[0].after == result
        jobs = list(session.scalars(select(NotificationJob).where(
            NotificationJob.reservation_id == booking_id,
        )))
        assert {job.key: job.event_kind for job in jobs} == {
            f"booking:{booking_id}:1": None, f"event:{booking_id}:1": "created",
        }

    # Once linked, a later schedule change must not prevent a replay.
    with Session(engine) as session, session.begin():
        session.get_one(VenueRecord, venue).hours = [None] * 7
    assert client.post(url).json() == result
    assert client.delete(
        f"/api/v1/venues/{venue}/reservations/{booking_id}", params={"version": 1},
    ).status_code == 204
    assert client.post(url).status_code == 409
    assert [row["id"] for row in client.get(base).json()] == [str(request_ids[1])]


@pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)
def test_website_request_confirmation_revalidates_current_schedule_and_closures(website_queue) -> None:
    venues, request_ids, actors, fields = website_queue
    venue, request_id = venues[0], request_ids[0]
    base = f"/api/v1/venues/{venue}/website-requests"
    url = f"{base}/{request_id}/confirm"
    client = TestClient(app)
    client.cookies.set(SESSION_NAME, serializer().dumps(actors[0]))
    with Session(engine) as session, session.begin():
        starts_at = session.get_one(WebsiteBookingRequest, request_id).starts_at
        session.add(BookingClosure(
            id=uuid4(), venue_id=venue, starts_at=starts_at,
            ends_at=starts_at + timedelta(hours=1), title="Тест", comment="",
            all_day=False, version=1, active=True,
        ))
    assert client.post(url).status_code == 409
    with Session(engine) as session, session.begin():
        session.get_one(VenueRecord, venue).hours = [None] * 7
    assert client.post(url).status_code == 422
    assert {row["id"] for row in client.get(base).json()} == {str(x) for x in request_ids[:2]}
    assert client.get(f"/api/v1/venues/{venue}/reservations", params={"date": fields.date}).json() == []
    with Session(engine) as session:
        assert session.get_one(WebsiteBookingRequest, request_id).reservation_id is None
        assert session.scalar(select(NotificationJob.key).where(
            NotificationJob.venue_id == venue,
        )) is None
