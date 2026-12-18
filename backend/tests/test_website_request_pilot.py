from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import SQLAlchemyError

from app import website_request_pilot as pilot
from app.main import app as staff_app


@pytest.fixture
def config(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WEBSITE_PILOT_ENABLED", "1")
    monkeypatch.delenv("WEBSITE_PILOT_NOTIFY_STAFF", raising=False)
    monkeypatch.setenv("WEBSITE_PILOT_VENUE", "beer-bar")
    monkeypatch.setenv("POSTGRES_DB", pilot.PILOT_DB)
    url = pilot.engine.url.set(database=pilot.PILOT_DB, host="127.0.0.1")
    monkeypatch.setattr(pilot, "engine", SimpleNamespace(url=url))


@pytest.mark.parametrize(("key", "value"), [
    ("WEBSITE_PILOT_ENABLED", "0"),
    ("WEBSITE_PILOT_VENUE", "other"),
    ("POSTGRES_DB", "booking"),
])
def test_pilot_rejects_non_pilot_config(config, monkeypatch, key, value) -> None:
    monkeypatch.setenv(key, value)
    with pytest.raises(RuntimeError):
        pilot.create_app()


@pytest.mark.parametrize("effective_override", [{"database": "booking"}, {"host": "db"}])
def test_pilot_checks_effective_database(config, monkeypatch, effective_override) -> None:
    url = pilot.engine.url.set(**effective_override)
    monkeypatch.setattr(pilot, "engine", SimpleNamespace(url=url))
    with pytest.raises(RuntimeError):
        pilot.create_app()


def booking_body():
    return {
        "id": str(uuid4()), "date": "2035-01-01", "time": "18:00", "count": 3,
        "name": "Тестовый гость", "phone": "+70000000042", "comment": "Синтетический комментарий",
    }


def test_pilot_has_one_route_and_staff_app_does_not_mount_it(config) -> None:
    app = pilot.create_app()
    assert [(route.path, route.methods) for route in app.routes] == [
        ("/api/booking-request", {"POST"}),
    ]
    assert "/api/booking-request" not in staff_app.openapi()["paths"]
    assert TestClient(staff_app).post("/api/booking-request", json={}).status_code == 404
    client = TestClient(app)
    assert client.get("/api/v1/venues").status_code == 404
    assert client.post("/api/v1/auth/telegram", json={}).status_code == 404
    assert client.get("/openapi.json").status_code == 404


def test_pilot_rejects_extra_fields_and_never_echoes_body(config, monkeypatch) -> None:
    intake = MagicMock()
    monkeypatch.setattr(pilot, "create_website_booking_request", intake)
    client = TestClient(pilot.create_app())
    body = booking_body()
    for payload in [
        {**body, "venue_id": "restaurant"},
        {**body, "venue": "restaurant"},
        {**body, "count": body["comment"]},
        {**body, "phone": "+70000000142"},
    ]:
        response = client.post("/api/booking-request", json=payload)
        assert response.status_code == 422
        assert response.headers["Cache-Control"] == "no-store"
        assert not response.headers.get("Set-Cookie")
        for field in ("name", "phone", "comment"):
            assert body[field] not in response.text
    intake.assert_not_called()


@pytest.mark.parametrize("venue", ["restaurant", "beer-bar"])
@pytest.mark.parametrize("notify", [False, True])
def test_pilot_uses_fixed_venue_and_returns_only_committed_receipt(
    config, monkeypatch, venue, notify,
) -> None:
    monkeypatch.setenv("WEBSITE_PILOT_VENUE", venue)
    if notify:
        monkeypatch.setenv("WEBSITE_PILOT_NOTIFY_STAFF", "1")
    body = booking_body()
    order = []
    session_factory = MagicMock()
    session = session_factory.return_value.__enter__.return_value
    txn = session.begin.return_value

    def fake_intake(actual_session, actual_venue, request_id, fields, *, notify_staff):
        assert notify_staff is notify
        assert actual_session is session
        assert actual_venue == venue
        assert fields.comment == body["comment"]
        order.append("insert")
        return request_id

    txn.__exit__.side_effect = lambda *exc: order.append("commit")
    monkeypatch.setattr(pilot, "Session", session_factory)
    monkeypatch.setattr(pilot, "create_website_booking_request", fake_intake)
    client = TestClient(pilot.create_app())
    response = client.post("/api/booking-request", json=body)
    assert order == ["insert", "commit"]
    assert response.status_code == 201
    assert response.json() == {"id": body["id"]}
    assert response.headers["Cache-Control"] == "no-store"
    assert not response.headers.get("Set-Cookie")

    txn.__exit__.side_effect = SQLAlchemyError(body["comment"])
    response = client.post("/api/booking-request", json=body)
    assert response.status_code == 503
    assert response.json() == {"detail": "Тестовое хранилище недоступно"}
    assert response.headers["Cache-Control"] == "no-store"


def test_pilot_ports_are_independent(monkeypatch) -> None:
    monkeypatch.delenv("WEBSITE_PILOT_PORT", raising=False)
    assert pilot.pilot_port() == 8700
    monkeypatch.setenv("WEBSITE_PILOT_PORT", "8701")
    assert pilot.pilot_port() == 8701
    for value in ("invalid", "0", "65536"):
        monkeypatch.setenv("WEBSITE_PILOT_PORT", value)
        with pytest.raises(RuntimeError):
            pilot.pilot_port()
