import os
from datetime import timedelta
from time import time
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest
from fastapi.testclient import TestClient
from joserfc import jwt
from joserfc.jwk import KeySet, RSAKey
from sqlalchemy import delete, select
from sqlalchemy.orm import Session
from test_api import TOKEN, signed_data

from app.access import db_now
from app.auth_models import DesktopSession, OIDCIdentity
from app.db import Staff, engine
from app.desktop_config import DESKTOP_COOKIE, STAGING_ORIGIN, DesktopConfig
from app.main import app
from app.telegram_oidc import (
    ISSUER,
    OIDCRejected,
    TelegramIdentity,
    telegram_id_as_int,
    validate_id_token,
)

DESKTOP = "/api/v1/auth/desktop"
STAFF_ID = 989_701
BLOCKED_ID = 989_702
REVOCATION_ID = 989_704
database = pytest.mark.skipif(os.getenv("RUN_POSTGRES_TESTS") != "1",
                              reason="requires migrated PostgreSQL")


@pytest.fixture(scope="module")
def signing_keys():
    key = RSAKey.generate_key(2048, parameters={"kid": "exercise"}, private=True)
    other = RSAKey.generate_key(2048, parameters={"kid": "exercise"}, private=True)
    return key, other, KeySet.import_key_set({"keys": [key.as_dict(private=False)]})


@pytest.mark.parametrize("change", ["ok", "signature", "nonce", "issuer", "audience", "expired",
                                    "missing_id", "string_id"])
def test_signed_token(signing_keys, change):
    key, other, keys = signing_keys
    config = DesktopConfig("enabled", STAGING_ORIGIN, "1234", "fixture")
    now = int(time())
    claims = {"iss": ISSUER, "aud": "1234", "sub": "999", "id": STAFF_ID,
              "nonce": "nonce", "iat": now - 2, "exp": now + 30}
    if change == "missing_id":
        del claims["id"]
    claims.update({
        "nonce": {"nonce": "other"},
        "issuer": {"iss": "https://other.invalid"},
        "audience": {"aud": "other"},
        "expired": {"exp": now - 1},
        "string_id": {"id": str(STAFF_ID)},
    }.get(change, {}))
    token = jwt.encode({"alg": "RS256", "kid": "exercise"}, claims,
                       other if change == "signature" else key)
    if change in {"ok", "string_id"}:
        assert validate_id_token(token, keys, config, "nonce") == TelegramIdentity(STAFF_ID, "999")
    else:
        with pytest.raises(OIDCRejected):
            validate_id_token(token, keys, config, "nonce")


def test_disabled_and_staging_scope(monkeypatch):
    client = TestClient(app, base_url=STAGING_ORIGIN)
    monkeypatch.setenv("DESKTOP_AUTH_MODE", "off")
    assert client.get(DESKTOP + "/status").json() == {"mode": "off"}
    assert client.get(DESKTOP + "/start").status_code == 404
    monkeypatch.setenv("DESKTOP_AUTH_MODE", "smoke")
    monkeypatch.setenv("BOOKING_DEPLOY_ENV", "restaurant-booking")
    monkeypatch.setenv("DESKTOP_AUTH_ORIGIN", "https://admin.tvpngate.cc")
    assert TestClient(app, base_url="https://admin.tvpngate.cc").get(
        DESKTOP + "/start").status_code == 404


@pytest.fixture
def desktop_client(monkeypatch):
    for name, value in {
        "DESKTOP_AUTH_MODE": "enabled",
        "BOOKING_DEPLOY_ENV": "restaurant-booking-staging",
        "DESKTOP_AUTH_ORIGIN": STAGING_ORIGIN,
        "DESKTOP_OIDC_VERIFIED": "true",
        "TELEGRAM_OIDC_CLIENT_ID": "99998888",
        "TELEGRAM_OIDC_CLIENT_SECRET": "fixture",
        "SESSION_SECRET": "synthetic-session-only",
        "BOT_TOKEN": TOKEN,
        "PUBLIC_URL": "https://mini.invalid",
    }.items():
        monkeypatch.setenv(name, value)
    with Session(engine) as db, db.begin():
        db.add_all([Staff(telegram_id=STAFF_ID, role="waiter", active=True),
                    Staff(telegram_id=BLOCKED_ID, role="admin", active=False),
                    Staff(telegram_id=REVOCATION_ID, role="waiter", active=True)])
    with TestClient(app, base_url=STAGING_ORIGIN, follow_redirects=False) as client:
        yield client
    with Session(engine) as db, db.begin():
        db.execute(delete(DesktopSession).where(DesktopSession.staff_id.in_([STAFF_ID, REVOCATION_ID])))
        db.execute(delete(OIDCIdentity).where(OIDCIdentity.staff_id.in_([STAFF_ID, REVOCATION_ID])))
        db.execute(delete(Staff).where(Staff.telegram_id.in_([STAFF_ID, BLOCKED_ID, REVOCATION_ID])))


def callback_url(client: TestClient) -> str:
    start = client.get(DESKTOP + "/start")
    assert start.status_code == 303
    query = parse_qs(urlsplit(start.headers["location"]).query)
    assert query["code_challenge_method"] == ["S256"]
    assert query["scope"] == ["openid profile"]
    assert query["nonce"][0]
    return DESKTOP + "/callback?" + urlencode({"state": query["state"][0], "code": "synthetic"})


@database
def test_desktop_callback_roles_activity_and_logout_all(desktop_client, monkeypatch):
    import app.desktop_auth as routes

    def exchange(config, code, verifier, nonce):
        assert config.callback == STAGING_ORIGIN + DESKTOP + "/callback"
        assert code == "synthetic" and len(verifier) >= 43 and nonce
        return TelegramIdentity(STAFF_ID, "a-different-subject")

    monkeypatch.setattr(routes, "exchange", exchange)
    callback = callback_url(desktop_client)
    stranger = TestClient(app, base_url=STAGING_ORIGIN, follow_redirects=False)
    assert stranger.get(callback).headers["location"].endswith("login=invalid")

    mini = TestClient(app, base_url="https://mini.invalid",
                      headers={"Origin": "https://mini.invalid"})
    proof = signed_data(STAFF_ID)
    assert mini.post("/api/v1/auth/telegram", json={"init_data": proof}).status_code == 204
    assert mini.post("/api/v1/auth/telegram", json={"init_data": proof}).status_code == 401
    assert mini.get("/api/v1/venues").status_code == 200
    response = desktop_client.get(callback)
    assert response.headers["location"].endswith("login=ok")
    cookie = response.headers["set-cookie"]
    assert all(value in cookie for value in (DESKTOP_COOKIE, "Secure", "HttpOnly", "SameSite=lax"))
    assert response.headers["cache-control"] == "no-store"
    assert desktop_client.get(callback).headers["location"].endswith("login=invalid")
    identity = desktop_client.get(DESKTOP + "/session").json()
    assert identity["role"] == "waiter"
    assert desktop_client.get("/api/v1/venues").json()["role"] == "waiter"
    assert desktop_client.get("/api/v1/staff").status_code == 403
    xsrf = {"Origin": STAGING_ORIGIN, "X-Booking-CSRF": identity["csrf"]}
    assert desktop_client.post(DESKTOP + "/activity").status_code == 403

    with Session(engine) as db, db.begin():
        row = db.scalar(select(DesktopSession).where(DesktopSession.staff_id == STAFF_ID))
        row.last_interaction_at = db_now(db) - timedelta(minutes=10)
        before = row.last_interaction_at
    devices = desktop_client.get(DESKTOP + "/sessions").json()
    assert len(devices) == 1 and devices[0]["current"]
    with Session(engine) as db:
        row = db.scalar(select(DesktopSession).where(DesktopSession.staff_id == STAFF_ID))
        assert row.last_interaction_at == before
    assert desktop_client.post(DESKTOP + "/activity", headers=xsrf).status_code == 204
    with Session(engine) as db:
        row = db.scalar(select(DesktopSession).where(DesktopSession.staff_id == STAFF_ID))
        assert row.last_interaction_at > before

    assert desktop_client.post("/api/v1/auth/logout-all", headers=xsrf).status_code == 204
    assert desktop_client.get(DESKTOP + "/session").status_code == 401
    assert mini.get("/api/v1/venues").status_code == 401
    assert mini.post("/api/v1/auth/telegram", json={"init_data": proof}).status_code == 401


@database
@pytest.mark.parametrize("staff_id", [BLOCKED_ID, 989_703])
def test_unavailable_staff_never_creates_working_session(desktop_client, monkeypatch, staff_id):
    monkeypatch.setattr("app.desktop_auth.exchange",
                        lambda *_: TelegramIdentity(staff_id, "subject"))
    assert desktop_client.get(callback_url(desktop_client)).headers["location"].endswith("login=denied")
    assert DESKTOP_COOKIE not in desktop_client.cookies
    with Session(engine) as db:
        assert db.get(Staff, 989_703) is None


@database
def test_expiry_and_staging_smoke_does_not_create_identity(desktop_client, monkeypatch):
    monkeypatch.setattr("app.desktop_auth.exchange",
                        lambda *_: TelegramIdentity(STAFF_ID, "subject"))
    assert desktop_client.get(callback_url(desktop_client)).headers["location"].endswith("login=ok")
    with Session(engine) as db, db.begin():
        row = db.scalar(select(DesktopSession).where(DesktopSession.staff_id == STAFF_ID))
        row.last_interaction_at = db_now(db) - timedelta(hours=1)
    assert desktop_client.get(DESKTOP + "/session").status_code == 401
    with Session(engine) as db, db.begin():
        db.execute(delete(OIDCIdentity).where(OIDCIdentity.staff_id == STAFF_ID))
        db.execute(delete(DesktopSession).where(DesktopSession.staff_id == STAFF_ID))
    monkeypatch.setenv("DESKTOP_AUTH_MODE", "smoke")
    response = desktop_client.get(callback_url(desktop_client))
    assert response.headers["location"].endswith("login=smoke")
    assert "__Host-booking-desktop" not in response.headers["set-cookie"]
    with Session(engine) as db:
        assert db.scalar(select(OIDCIdentity).where(OIDCIdentity.staff_id == STAFF_ID)) is None
        assert db.scalar(select(DesktopSession).where(DesktopSession.staff_id == STAFF_ID)) is None

@database
def test_deactivated_staff_is_forbidden_and_old_sessions_stay_revoked(
    desktop_client, monkeypatch
):
    monkeypatch.setattr("app.desktop_auth.exchange",
                        lambda *_: TelegramIdentity(REVOCATION_ID, "subject"))
    assert desktop_client.get(callback_url(desktop_client)).headers["location"].endswith("login=ok")
    mini = TestClient(app, base_url="https://mini.invalid",
                      headers={"Origin": "https://mini.invalid"})
    assert mini.post("/api/v1/auth/telegram",
                     json={"init_data": signed_data(REVOCATION_ID)}).status_code == 204
    with Session(engine) as db, db.begin():
        staff = db.get(Staff, REVOCATION_ID)
        staff.active = False
        staff.session_epoch += 1
        staff.auth_not_before = db_now(db)
    assert desktop_client.get(DESKTOP + "/session").status_code == 403
    assert mini.get("/api/v1/venues").status_code == 403
    with Session(engine) as db, db.begin():
        db.get(Staff, REVOCATION_ID).active = True
    assert desktop_client.get(DESKTOP + "/session").status_code == 401
    assert mini.get("/api/v1/venues").status_code == 401


@pytest.mark.parametrize("value", [
    True, False, 1.0, None, [], {}, 0, "0", -1, "-1", "+1", " 1",
    "1.0", "1e2", "１２", "١", "", 2**63, str(2**63), "9" * 6000,
])
def test_id_format_and_range(value):
    with pytest.raises(OIDCRejected):
        telegram_id_as_int(value)


@pytest.mark.parametrize("value", [2**63 - 1, str(2**63 - 1), "000" + str(2**63 - 1)])
def test_id_upper_bound(value):
    assert telegram_id_as_int(value) == 2**63 - 1
