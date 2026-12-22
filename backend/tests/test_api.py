import hashlib
import hmac
import json
import os
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode

import pytest
from fastapi.testclient import TestClient

from app.bootstrap import main as bootstrap_owner
from app.main import app

TOKEN = "123456:test-telegram-token"


def signed_data(user_id: int, age_minutes: int = 0) -> str:
    now = datetime.now(UTC) - timedelta(minutes=age_minutes)
    fields = {
        "auth_date": str(int(now.timestamp())),
        "user": json.dumps({"id": user_id, "first_name": "Анна"}),
    }
    key = hmac.digest(b"WebAppData", TOKEN.encode(), hashlib.sha256)
    signed = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
    return urlencode({**fields, "hash": hmac.new(key, signed.encode(), hashlib.sha256).hexdigest()})


def test_venues_requires_a_session() -> None:
    assert TestClient(app).get("/api/v1/venues").status_code == 401


def test_openapi_documents_conflict_body_and_version_headers() -> None:
    paths = app.openapi()["paths"]
    venues = "/api/v1/venues/{venue_id}"
    operations = {
        (venues + "/reservations", "post"): "creation_replay_conflict",
        (venues + "/reservations/{booking_id}", "patch"): "version_conflict",
        (venues + "/reservations/{booking_id}", "delete"): None,
        (venues + "/settings", "patch"): "settings_version_conflict",
        (venues + "/closures", "post"): None,
        (venues + "/closures/{closure_id}", "patch"): None,
        (venues + "/closures/{closure_id}", "delete"): None,
    }
    for (path, method), code in operations.items():
        response = paths[path][method]["responses"]["409"]
        schema = response["content"]["application/json"]["schema"]
        common = {"$ref": "#/components/schemas/ConflictDetail"}
        if code == "creation_replay_conflict":
            assert schema["anyOf"] == [
                common, {"$ref": "#/components/schemas/CreationReplayConflict"},
            ]
        else:
            assert schema == common
        headers = response.get("headers", {})
        if code is None:
            assert "X-Booking-Error" not in headers
        else:
            header = headers["X-Booking-Error"]
            assert header["schema"]["const"] == code
            assert header.get("required", False) == (code == "settings_version_conflict")


def test_expired_and_tampered_telegram_data(mini_client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BOT_TOKEN", TOKEN)
    client = mini_client()
    response = client.post("/api/v1/auth/telegram", json={"init_data": signed_data(123)},
                           headers={"Origin": "https://other.invalid"})
    assert response.status_code == 403
    assert "set-cookie" not in response.headers
    for data in [signed_data(123, age_minutes=10), signed_data(123) + "0", "x"]:
        assert client.post("/api/v1/auth/telegram", json={"init_data": data}).status_code == 401


@pytest.mark.skipif(os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL")
def test_telegram_login_and_venues(mini_client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BOT_TOKEN", TOKEN)
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "123")
    monkeypatch.setenv("APP_VERSION", "0.1.0")
    monkeypatch.setenv("BOOKING_DEPLOY_ENV", "restaurant-booking-staging")
    bootstrap_owner()
    client = mini_client()
    assert client.get("/api/health/ready").status_code == 200
    assert client.post(
        "/api/v1/auth/telegram", json={"init_data": signed_data(456)}
    ).status_code == 403
    response = client.post("/api/v1/auth/telegram", json={"init_data": signed_data(123)})
    assert response.status_code == 204
    assert "HttpOnly" in response.headers["set-cookie"]
    venues = client.get("/api/v1/venues")
    assert venues.status_code == 200
    assert venues.json()["role"] == "admin"
    assert [v["id"] for v in venues.json()["venues"]] == ["restaurant", "beer-bar"]
    assert [v["name"] for v in venues.json()["venues"]] == ["Пицца Паста Гриль", "ПивБар"]
    assert venues.json()["version"] == "0.1.0"

    monkeypatch.setenv("BOOKING_DEPLOY_ENV", "restaurant-booking")
    production_venues = client.get("/api/v1/venues")
    assert production_venues.status_code == 200
    assert "version" not in production_venues.json()
