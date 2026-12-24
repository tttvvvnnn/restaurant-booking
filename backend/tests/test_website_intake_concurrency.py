import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, time, timedelta
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.booking_models import NotificationJob, VenueRecord, WebsiteBookingRequest
from app.db import engine
from app.website_intake import Intake, save

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


@pytest.mark.parametrize(("reuse_uuid", "expected"), [(True, [201, 201]), (False, [201, 409])])
def test_concurrent_intake_creates_one_request_and_one_set_of_jobs(monkeypatch, reuse_uuid, expected):
    monkeypatch.setenv("WEBSITE_INTAKE_NOTIFY", "1")
    venues = [f"intake-{uuid4().hex[:12]}" for _ in range(2)]
    with Session(engine) as db, db.begin():
        db.add_all(VenueRecord(
            id=venue, name="Synthetic venue", timezone="UTC", step=15,
            hours=[{"opens": "12:00", "closes": "00:00"}] * 7,
            digest_at=time(10), reminder_minutes=30,
            booking_notifications={"website_request": True, "website_reminder": True},
        ) for venue in venues)
    data = Intake(
        id=uuid4(), date=(datetime.now(UTC) + timedelta(days=3)).date(), time=time(18),
        name="Тест WEB-02", phone="+70000000042", count=3,
    )
    barrier = Barrier(2)

    def send(payload):
        barrier.wait(timeout=10)
        return save(venues[0], payload).status_code

    try:
        retry = data.model_copy(update={
            "id": data.id if reuse_uuid else uuid4(),
            "phone": "8 (000) 000-00-42",
        })
        with ThreadPoolExecutor(max_workers=2) as pool:
            assert sorted(pool.map(send, [data, retry])) == expected
        with Session(engine) as db:
            stored_id = db.scalars(select(WebsiteBookingRequest.id).where(
                WebsiteBookingRequest.venue_id == venues[0],
            )).one()
        committed = data.model_copy(update={"id": stored_id, "phone": "000 000-00-42"})
        assert save(venues[0], committed).body == b'{"code":"accepted"}'
        with Session(engine) as db:
            requests = db.scalars(select(WebsiteBookingRequest).where(
                WebsiteBookingRequest.venue_id == venues[0],
            )).all()
            assert len(requests) == 1
            jobs = db.scalars(select(NotificationJob.event_kind).where(
                NotificationJob.website_request_id == requests[0].id,
            )).all()
            assert sorted(jobs) == ["website_reminder", "website_request"]
            assert requests[0].id == stored_id
            assert requests[0].phone == "+70000000042"
        changed = data.model_copy(update={"id": uuid4(), "count": 4})
        assert save(venues[0], changed).body == b'{"code":"duplicate_changed"}'
        same_uuid_changed = changed.model_copy(update={"id": stored_id})
        assert save(venues[0], same_uuid_changed).body == b'{"code":"uuid_conflict"}'
        assert save(venues[1], same_uuid_changed).body == b'{"code":"uuid_conflict"}'
        assert save(venues[1], changed).status_code == 201
    finally:
        with Session(engine) as db, db.begin():
            db.execute(delete(NotificationJob).where(NotificationJob.venue_id.in_(venues)))
            db.execute(delete(WebsiteBookingRequest).where(WebsiteBookingRequest.venue_id.in_(venues)))
            db.execute(delete(VenueRecord).where(VenueRecord.id.in_(venues)))
