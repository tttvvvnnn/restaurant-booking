import json
import os
from copy import deepcopy
from datetime import timedelta
from pathlib import Path
from secrets import token_urlsafe
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app import cms
from app.access import db_now, desktop_csrf, digest
from app.auth_models import DesktopSession
from app.cms_models import CmsPreview, CmsSection
from app.db import Staff, engine
from app.desktop_config import DESKTOP_COOKIE, STAGING_ORIGIN
from app.main import app

ROOT = "/api/v1/cms/sites"
BAR = ROOT + "/beer-bar"
RESTAURANT = ROOT + "/restaurant"
ACTORS = (991_501, 991_502)
database = pytest.mark.skipif(os.getenv("RUN_POSTGRES_TESTS") != "1",
                              reason="requires migrated PostgreSQL")


@pytest.fixture
def editors(monkeypatch):
    for name, value in {
        "DESKTOP_AUTH_MODE": "enabled",
        "BOOKING_DEPLOY_ENV": "restaurant-booking-staging",
        "DESKTOP_AUTH_ORIGIN": STAGING_ORIGIN,
        "DESKTOP_OIDC_VERIFIED": "true",
        "TELEGRAM_OIDC_CLIENT_ID": "99998888",
        "TELEGRAM_OIDC_CLIENT_SECRET": "fixture",
        "SESSION_SECRET": "synthetic-session-only",
    }.items():
        monkeypatch.setenv(name, value)

    def fake_renderer(path, *, payload=None, max_bytes=0):
        if path.startswith("/internal/snapshot/"):
            site = path.rsplit("/", 1)[1]
            path = Path(__file__).resolve().parents[2] / "websites" / "seed" / f"{site}.json"
            snapshot = json.loads(path.read_text(encoding="utf-8"))
            return json.dumps(snapshot | {"name": site}).encode()
        if path.startswith("/internal/render/"):
            assert payload["published"]["id"] == "bar"
            assert payload["draft"]["hero"]["name"] == "Draft only"
            return b"<h1>Draft only</h1>"
        assert path == "/internal/media/bar/v1/hero.webp"
        return b"fixture-media"

    monkeypatch.setattr(cms, "renderer", fake_renderer)
    tokens = [token_urlsafe(32) for _ in ACTORS]
    with Session(engine) as db, db.begin():
        now = db_now(db)
        db.add_all(Staff(telegram_id=actor, role=role) for actor, role in zip(ACTORS, ("admin", "waiter")))
        db.flush()
        db.add_all(DesktopSession(staff_id=actor, token_digest=digest(token), epoch=0,
                                  created_at=now, last_interaction_at=now,
                                  expires_at=now + timedelta(hours=1))
                   for actor, token in zip(ACTORS, tokens))
    with TestClient(app, base_url=STAGING_ORIGIN) as admin, TestClient(
        app, base_url=STAGING_ORIGIN
    ) as waiter:
        for client, token in zip((admin, waiter), tokens):
            client.cookies.set(DESKTOP_COOKIE, token)
            client.headers.update({"Origin": STAGING_ORIGIN, "X-Booking-CSRF": desktop_csrf(token)})
        yield admin, waiter
    with Session(engine) as db, db.begin():
        db.execute(delete(CmsPreview).where(CmsPreview.staff_id.in_(ACTORS)))
        db.execute(delete(CmsSection).where(CmsSection.site_id.in_(("beer-bar", "restaurant"))))
        db.execute(delete(DesktopSession).where(DesktopSession.staff_id.in_(ACTORS)))
        db.execute(delete(Staff).where(Staff.telegram_id.in_(ACTORS)))


def load(client, root=BAR):
    response = client.get(root + "/sections")
    assert response.status_code == 200
    if not response.json():
        response = client.post(root + "/sections")
        assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    return {entry["key"]: entry for entry in response.json()}


def edit(client, key, revision, request_id=None, **changes):
    return client.patch(BAR + "/sections/" + key, headers={
        "Idempotency-Key": request_id or str(uuid4()),
    }, json={"baseRevision": revision, "editSessionId": '00000000-0000-4000-8000-000000000001',
             "changes": changes})


@database
def test_cms_scoped_draft_merge_conflict_and_replay(editors):
    admin, waiter = editors
    assert {site["id"] for site in admin.get(ROOT).json()} == {"beer-bar", "restaurant"}
    assert waiter.get(ROOT).status_code == 403
    assert waiter.get(BAR + "/sections").status_code == 403
    assert waiter.post(BAR + "/sections").status_code == 403
    assert load(admin)["hero"]["data"]["name"] == "bar"
    assert load(admin, RESTAURANT)["hero"]["data"]["name"] == "italia"
    csrf = admin.headers["X-Booking-CSRF"]
    admin.headers["X-Booking-CSRF"] = "incorrect"
    assert edit(admin, "hero", 0, name="Draft only").status_code == 403
    admin.headers["X-Booking-CSRF"] = csrf

    request_id = str(uuid4())
    first = edit(admin, "hero", 0, request_id, name="Draft only")
    assert first.status_code == 200
    assert first.json()["revision"] == 1
    assert edit(admin, "hero", 0, request_id, name="Draft only").json() == first.json()
    assert edit(admin, "hero", 0, request_id, name="Other").status_code == 409
    merged = edit(admin, "hero", 0, intro="Independent edit").json()
    assert merged["revision"] == 2
    assert merged["data"]["name"] == "Draft only"
    conflict = edit(admin, "hero", 0, name="Concurrent edit")
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["fields"] == ["name"]
    assert conflict.json()["detail"]["current"] == merged
    assert edit(admin, "contacts", 0, mapUrl="javascript:alert(1)").status_code == 422
    assert edit(admin, "structure", 0, order=["contacts"]).status_code == 422
    assert load(admin, RESTAURANT)["hero"]["revision"] == 0


def test_preview_page_renders_safe_unavailable_message(monkeypatch):
    monkeypatch.setattr(cms, "preview_data", lambda *_args: {})

    def offline(*_args, **_kwargs):
        raise cms.error(503, "cms_renderer", "Internal diagnostic fixture")

    monkeypatch.setattr(cms, "renderer", offline)
    with TestClient(app, base_url=STAGING_ORIGIN) as client:
        response = client.get(BAR + f"/previews/{uuid4()}/page/home")
    assert response.status_code == 503
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "private, no-store"
    assert "script-src 'none'" in response.headers["content-security-policy"]
    assert "Предпросмотр временно недоступен" in response.text
    assert "Internal diagnostic fixture" not in response.text


@database
def test_preview_pins_saved_content_and_guards_every_resource(editors):
    admin, waiter = editors
    load(admin)
    assert edit(admin, "hero", 0, name="Draft only").status_code == 200
    revisions = {key: row["revision"] for key, row in load(admin).items()}
    assert admin.post(BAR + "/previews", json={"revisions": {}}).status_code == 409
    created = admin.post(BAR + "/previews", json={"revisions": revisions})
    assert created.status_code == 201
    preview = "/previews/" + created.json()["id"]
    assert edit(admin, "hero", 1, name="Newer draft").status_code == 200
    html = admin.get(BAR + preview + "/page/home")
    assert html.text == "<h1>Draft only</h1>"
    assert "private, no-store" == html.headers["cache-control"]
    assert "noindex" in html.headers["x-robots-tag"]
    assert "form-action 'none'" in html.headers["content-security-policy"]
    assert admin.get(RESTAURANT + preview + "/page/home").status_code == 404
    assert waiter.get(BAR + preview + "/assets/hero.webp").status_code == 403
    assert admin.get(BAR + preview + "/assets/hero.webp").content == b"fixture-media"
    with Session(engine) as db, db.begin():
        row = db.get(CmsPreview, UUID(created.json()["id"]))
        row.expires_at = db_now(db)
    assert admin.get(BAR + preview + "/assets/hero.webp").status_code == 404


@database
def test_existing_drafts_gain_independent_catalogs_and_keep_revisions(editors):
    admin, waiter = editors
    load(admin)
    hero = edit(admin, "hero", 0, name="Existing draft").json()
    with Session(engine) as db, db.begin():
        db.execute(delete(CmsSection).where(
            CmsSection.site_id == "beer-bar",
            CmsSection.key.in_(("menuCatalog", "drinksCatalog")),
        ))

    initialized = admin.post(BAR + "/sections")
    assert initialized.status_code == 200
    current = {row["key"]: row for row in initialized.json()}
    assert current["hero"] == hero
    catalog = current["drinksCatalog"]
    assert catalog["revision"] == 0
    categories = catalog["data"]["categories"]
    assert edit(admin, "drinksCatalog", 0, categories=categories[1:]).status_code == 422
    changed = deepcopy(categories)
    changed[0]["items"][0]["variants"][0]["amountMinor"] = 123456
    changed[0]["items"][0]["available"] = False
    request_id = str(uuid4())
    saved = edit(admin, "drinksCatalog", 0, request_id, categories=changed)
    assert saved.status_code == 200
    assert saved.json()["data"]["categories"] == changed
    assert saved.json()["revision"] == 1
    assert edit(admin, "drinksCatalog", 0, request_id, categories=changed).json() == saved.json()
    assert edit(admin, "drinksCatalog", 0, categories=categories).status_code == 409
    assert edit(admin, "drinksCatalog", 1, photos=["new-media"]).status_code == 422
    assert waiter.get(BAR + "/sections/drinksCatalog").status_code == 403
    assert admin.get(BAR + "/sections/drinksCatalog").json() == saved.json()

    restaurant = load(admin, RESTAURANT)["drinksCatalog"]
    assert restaurant["revision"] == 0
    assert restaurant["data"]["categories"][0]["items"][0]["title"] != changed[0]["items"][0]["title"]
