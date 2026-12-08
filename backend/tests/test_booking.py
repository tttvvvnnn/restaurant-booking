import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking_models import GuestProfile, NotificationJob
from app.bootstrap import main as bootstrap_owner
from app.db import engine
from app.main import app
from app.staff_profiles import record_profile

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


def test_booking_lifecycle(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "301")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    assert record_profile(301, "Мария", "Соколова", "maria_sokolova", request_access=True)
    client = TestClient(app)
    client.cookies.set(SESSION_NAME, serializer().dumps(301))
    path = "/api/v1/venues/restaurant"
    payload = {
        "id": str(uuid4()), "date": "2032-12-03", "time": "18:15",
        "name": "Анна Волкова", "phone": "8 000 000-00-42", "count": 4,
        "comment": "У окна",
    }
    created = client.post(path + "/reservations", json=payload)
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


def test_staff_request_grant_and_revoke(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "401")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    client = TestClient(app)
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
