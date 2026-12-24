from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import website_intake as intake
from app.main import app

BAR = "b" * 40
REST = "r" * 40
PATH = "/internal/website-booking/"


@pytest.fixture
def payload(monkeypatch):
    monkeypatch.setenv("BOOKING_DEPLOY_ENV", "restaurant-booking-staging")
    monkeypatch.setenv("WEBSITE_INTAKE_MODE", "synthetic")
    monkeypatch.setenv("WEBSITE_INTAKE_TOKEN_BAR", BAR)
    monkeypatch.setenv("WEBSITE_INTAKE_TOKEN_REST", REST)
    return {
        "id": str(uuid4()), "date": "2035-01-01", "time": "18:00", "count": 3,
        "name": "Тест WEB-02", "phone": "+70000000042",
    }


@pytest.mark.parametrize(("venue", "key"), [("beer-bar", BAR), ("restaurant", REST)])
def test_intake_passes_only_authenticated_venue(monkeypatch, payload, venue, key):
    def save(actual, data):
        assert actual == venue
        assert str(data.id) == payload["id"]
        return intake.reply(201, "accepted")

    monkeypatch.setattr(intake, "save", save)
    response = TestClient(app).post(PATH + venue, json=payload, headers={"Authorization": f"Bearer {key}"})
    assert response.status_code == 201
    assert response.json() == {"code": "accepted"}


def test_intake_fails_closed(monkeypatch, payload):
    def unexpected_save(*_):
        pytest.fail("invalid request reached storage")

    monkeypatch.setattr(intake, "save", unexpected_save)
    client = TestClient(app)
    path = PATH + "beer-bar"
    headers = {"Authorization": f"Bearer {BAR}"}
    assert client.post(path, json=payload).status_code == 403
    assert client.post(PATH + "restaurant", json=payload, headers=headers).status_code == 403
    for extra in ({"venue_id": "restaurant"}, {"name": "Sentinel"}, {"comment": "Sentinel"}):
        response = client.post(path, json=payload | extra, headers=headers)
        assert response.status_code == 422
        assert "Sentinel" not in response.text
    assert client.post(path, json={"name": "x" * 8192}, headers=headers).status_code == 413
    for mode in ("off", "live"):
        monkeypatch.setenv("WEBSITE_INTAKE_MODE", mode)
        assert client.post(path, json=payload, headers=headers).status_code == 404
