import os
from concurrent.futures import ThreadPoolExecutor
from datetime import time
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking_models import AuditEvent, GuestProfile, NotificationJob, Reservation, VenueRecord
from app.bootstrap import main as bootstrap_owner
from app.db import Staff, engine
from app.staff_profiles import record_profile

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


def test_booking_lifecycle(mini_client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "301")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    assert record_profile(301, "Мария", "Соколова", "maria_sokolova", request_access=True)
    client = mini_client()
    client.cookies.set(SESSION_NAME, serializer().dumps(301))
    path = "/api/v1/venues/restaurant"
    payload = {
        "id": str(uuid4()), "date": "2032-12-03", "time": "18:15",
        "name": "Анна Волкова", "phone": "8 000 000-00-42", "count": 4,
        "comment": "У окна",
    }
    for origin in ("https://other.invalid", "http://sibling.testserver", "null"):
        assert client.post(path + "/reservations", json=payload,
                           headers={"Origin": origin, "Referer": "http://testserver/"}
                           ).status_code == 403
    trusted_origin = client.headers.pop("Origin")
    assert client.post(path + "/reservations", json=payload,
                       headers={"X-Forwarded-Host": "testserver"}).status_code == 403
    created = client.post(path + "/reservations", json=payload,
                          headers={"Referer": "http://testserver/calendar"})
    client.headers["Origin"] = trusted_origin
    assert created.status_code == 201, created.text
    assert created.json()["phone"] == "+70000000042"
    for phone in ("+7 (000) 000-00-42", "8 000 000-00-42", "0000000042", "0042"):
        result = client.post(path + "/reservations/search", json={"phone": phone})
        assert result.status_code == 200 and [row["id"] for row in result.json()] == [payload["id"]]
    assert client.post("/api/v1/venues/beer-bar/reservations/search",
                       json={"phone": "0042"}).json() == []
    assert client.post(path + "/reservations/search", json={"phone": "42"}).status_code == 422
    assert client.post(path + "/reservations", json=payload).status_code == 201
    assert client.get(path + "/calendar?month=2032-12").json() == [
        {"date": "2032-12-03", "reservations": 1, "guests": 4},
    ]
    item = "/reservations/" + payload["id"]
    assert client.get("/api/v1/venues/beer-bar" + item).status_code == 404
    assert client.patch(path + item, json={"version": 1, "status": "arrived"}).status_code == 200
    def job_keys() -> list[str]:
        with Session(engine) as session:
            return list(session.scalars(select(NotificationJob.key).where(
                NotificationJob.reservation_id == created.json()["id"],
            ).order_by(NotificationJob.key)))

    before_jobs = job_keys()
    before_history = client.get(path + item + "/history").json()
    stale = client.patch(path + item, json={"version": 1, "status": "no_show"})
    assert stale.status_code == 409 and stale.headers["X-Booking-Error"] == "version_conflict"
    invalid_visit = {**payload, "date": "2032-12-04", "time": "03:30"}
    assert client.patch(path + item, json={"version": 2, "fields": invalid_visit}).status_code == 422
    assert client.get(path + item + "/history").json() == before_history
    assert job_keys() == before_jobs
    lookup = client.post(path + "/guests/lookup", json={"phone": payload["phone"]}).json()
    assert lookup["visits"] == 1
    assert lookup["name"] == payload["name"]
    with Session(engine) as session:
        profile = session.get(GuestProfile, ("restaurant", "+70000000042"))
        assert profile is not None and profile.name == payload["name"]
        assert session.get(GuestProfile, ("beer-bar", "+70000000042")) is None
    fields = {key: value for key, value in payload.items() if key != "id"}
    fields["phone"] = "+70000000043"
    assert client.patch(path + item, json={"version": 2, "fields": fields}).status_code == 200
    with Session(engine) as session:
        assert session.get(GuestProfile, ("restaurant", "+70000000042")) is None
        assert session.get(GuestProfile, ("restaurant", "+70000000043")) is not None
    assert client.delete(path + item + "?version=3").status_code == 204
    with Session(engine) as session:
        assert session.get(GuestProfile, ("restaurant", "+70000000043")) is None
    assert client.get(path + item).status_code == 404
    history = client.get(path + item + "/history").json()
    assert len(history) == 4
    assert history[0]["actor_name"] == "Мария Соколова"
    assert history[0]["actor_username"] == "maria_sokolova"
    assert "actor" not in history[0]


def test_staff_request_grant_and_revoke(mini_client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "401")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    client = mini_client()
    client.cookies.set(SESSION_NAME, serializer().dumps(401))
    path = "/api/v1/staff"

    assert client.put(path + "/402", json={"role": "waiter"}).status_code == 404
    assert not record_profile(402, "Илья", "Орлов", "ilya_orlov", request_access=True)
    person = next(p for p in client.get(path).json() if p["telegram_id"] == "402")
    assert (person["display_name"], person["username"], person["active"]) == (
        "Илья Орлов", "ilya_orlov", False,
    )
    assert client.put(path + "/402", json={"role": "waiter"}).status_code == 204
    assert record_profile(402, "Илья", "Орлов", None, request_access=False)
    person = next(p for p in client.get(path).json() if p["telegram_id"] == "402")
    assert person["active"] and person["username"] is None
    assert client.delete(path + "/402").status_code == 204
    assert all(p["telegram_id"] != "402" for p in client.get(path).json())

@pytest.fixture
def replay_bookings(mini_client, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SESSION_SECRET", "synthetic-booking-replay")
    actors = (87301, 87302)
    venues = [f"replay-{uuid4().hex[:12]}" for _ in range(2)]
    with Session(engine) as db, db.begin():
        for actor in actors:
            if db.get(Staff, actor) is None:
                db.add(Staff(telegram_id=actor, active=True, role="waiter"))
        for venue in venues:
            db.add(VenueRecord(
                id=venue, name="Тест", timezone="Europe/Moscow", step=15,
                hours=[{"opens": "12:00", "closes": "00:00"}] * 7,
                digest_at=time(10), reminder_minutes=30, chat_id=-10001,
                booking_notifications={"created": True},
            ))
    clients = [mini_client(), mini_client()]
    for actor, client in zip(actors, clients, strict=True):
        client.cookies.set(SESSION_NAME, serializer().dumps(actor))
    paths = [f"/api/v1/venues/{venue}/reservations" for venue in venues]
    fields = {
        "date": "2038-12-03", "time": "18:30", "name": "Тестовый гость",
        "phone": "+70000000123", "count": 4, "comment": "У окна",
    }
    return clients, paths, fields


def test_creation_replay_compares_original_and_never_queues_twice(replay_bookings) -> None:
    (author, colleague), (path, other_venue), fields = replay_bookings
    booking_id = uuid4()
    payload = {"id": str(booking_id), **fields}
    original = author.post(path, json=payload)
    assert original.status_code == 201
    url = f"{path}/{booking_id}"
    with Session(engine) as db:
        initial_jobs = list(db.scalars(select(NotificationJob.key).where(
            NotificationJob.reservation_id == booking_id,
        )))
        created_at = db.get_one(Reservation, booking_id).created_at
    assert len(initial_jobs) == 2

    equal = author.post(path, json={**payload, "phone": "8 (000) 000-01-23",
                                    "name": "  Тестовый гость  ", "comment": " У окна "})
    assert equal.status_code == 201 and equal.json() == original.json()
    for change in (
        {"count": 5}, {"date": "2038-12-04"}, {"time": "18:45"},
        {"phone": "+70000000124"}, {"name": "Другое имя"}, {"comment": "В зале"},
    ):
        rejected = author.post(path, json={**payload, **change})
        assert rejected.status_code == 409
        assert rejected.headers["X-Booking-Error"] == "creation_replay_conflict"
        assert rejected.json()["detail"]["original"] == original.json()

    changed = colleague.patch(url, json={"version": 1, "fields": {**fields, "count": 7}})
    assert changed.status_code == 200 and changed.json()["version"] == 2
    assert author.post(path, json=payload).json() == changed.json()
    edited_replay = author.post(path, json={**payload, "count": 7})
    assert edited_replay.status_code == 409
    assert edited_replay.json()["detail"]["original"]["count"] == 4
    with Session(engine) as db:
        assert db.get_one(Reservation, booking_id).created_at == created_at
        last_edit = db.scalar(select(AuditEvent).where(
            AuditEvent.reservation_id == booking_id, AuditEvent.action == "updated",
        ).order_by(AuditEvent.id.desc()))
        assert last_edit is not None and last_edit.occurred_at >= created_at
        last_edit_at = last_edit.occurred_at

    no_change = colleague.patch(url, json={"version": 2, "fields": {**fields, "count": 7}})
    assert no_change.json()["version"] == 2
    for client, location in ((colleague, path), (author, other_venue)):
        forbidden = client.post(location, json=payload)
        assert forbidden.status_code == 409
        assert isinstance(forbidden.json()["detail"], str)
        assert "X-Booking-Error" not in forbidden.headers

    assert colleague.delete(url + "?version=2").status_code == 204
    deleted_replay = author.post(path, json=payload)
    assert deleted_replay.status_code == 409 and isinstance(deleted_replay.json()["detail"], str)
    with Session(engine) as db:
        actions = db.scalars(select(AuditEvent).where(
            AuditEvent.reservation_id == booking_id,
        ).order_by(AuditEvent.id)).all()
        assert [event.action for event in actions] == ["created", "updated", "deleted"]
        assert actions[1].occurred_at == last_edit_at <= actions[2].occurred_at
        assert set(db.scalars(select(NotificationJob.key).where(
            NotificationJob.reservation_id == booking_id,
        ))) == {*initial_jobs, f"event:{booking_id}:2", f"delete:{booking_id}:2"}


def test_same_uuid_is_serialized_across_venues_and_missing_audit_rejected(replay_bookings) -> None:
    clients, paths, fields = replay_bookings
    booking_id = uuid4()
    payload = {"id": str(booking_id), **fields}
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda i: clients[i].post(paths[i], json=payload), range(2)))
    assert sorted(result.status_code for result in results) == [201, 409]
    winner = next(i for i, result in enumerate(results) if result.status_code == 201)
    with Session(engine) as db, db.begin():
        event = db.scalar(select(AuditEvent).where(
            AuditEvent.reservation_id == booking_id, AuditEvent.action == "created",
        ))
        assert event is not None
        db.delete(event)
    unverified = clients[winner].post(paths[winner], json=payload)
    assert unverified.status_code == 409 and isinstance(unverified.json()["detail"], str)
    assert "X-Booking-Error" not in unverified.headers
