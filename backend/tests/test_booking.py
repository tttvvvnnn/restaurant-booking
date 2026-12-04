import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.access import SESSION_NAME, serializer
from app.bootstrap import main as bootstrap_owner
from app.main import app

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


def test_booking_lifecycle(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "301")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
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
    assert client.post(path + "/reservations", json=payload).status_code == 201
    assert client.get(path + "/calendar?month=2032-12").json() == [
        {"date": "2032-12-03", "reservations": 1, "guests": 4},
    ]
    item = "/reservations/" + payload["id"]
    assert client.get("/api/v1/venues/beer-bar" + item).status_code == 404
    assert client.patch(path + item, json={"version": 1, "status": "arrived"}).status_code == 200
    assert client.patch(path + item, json={"version": 1, "status": "no_show"}).status_code == 409
    lookup = client.post(path + "/guests/lookup", json={"phone": payload["phone"]}).json()
    assert lookup["visits"] == 1
    assert lookup["name"] == payload["name"]
    assert client.delete(path + item + "?version=2").status_code == 204
    assert client.get(path + item).status_code == 404
    assert len(client.get(path + item + "/history").json()) == 3
