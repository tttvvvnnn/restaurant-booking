import json
import os
from copy import deepcopy
from datetime import timedelta
from pathlib import Path
from secrets import token_urlsafe
from subprocess import run
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app import cms, cms_chooser, cms_publications
from app.access import db_now, desktop_csrf, digest
from app.auth_models import DesktopSession
from app.cms_catalog import categories_adapter
from app.cms_excel import workbook_bytes
from app.cms_models import CmsPreview, CmsSection
from app.cms_publication_models import CmsPublication, CmsPublicationAudit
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
        db.execute(delete(CmsPublicationAudit))
        db.execute(delete(CmsPublication))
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


@database
def test_cms_publication_reconciles_then_restores_draft(editors, monkeypatch):
    client, waiter = editors
    snapshots = {site: cms.source(site) for site in cms.SITES}
    original = deepcopy(snapshots)
    calls = []
    lost = True

    def writer(site, action="", data=None):
        nonlocal lost
        if not action:
            return deepcopy(snapshots[site])
        if action == "/plan":
            return deepcopy(data["published"] | data["draft"].get("hero", {}))
        assert action == "/activate"
        candidate = data["snapshot"]
        assert snapshots[site]["version"] in {data["baseVersion"], candidate["version"]}
        if snapshots[site] != candidate:
            calls.append(site)
            snapshots[site] = deepcopy(candidate)
        if lost:
            lost = False
            raise cms.error(503, "cms_publisher", "ACK lost")
        return deepcopy(candidate)

    monkeypatch.setattr(cms_publications, "writer", writer)
    rows = load(client)
    history = BAR + "/publications"
    assert waiter.get(history).status_code == 403
    assert client.get(history).json()["changed"] == []
    edit(client, "hero", rows["hero"]["revision"], name="Заголовок CMS-07").raise_for_status()
    edit(client, "contacts", rows["contacts"]["revision"], address="Не публикуем").raise_for_status()

    def revisions():
        return {key: value["revision"] for key, value in load(client).items()}

    assert set(client.get(history).json()["changed"]) == {"hero", "contacts"}
    plan = client.post(BAR + "/publish-plans", json={"sections": ["hero"], "revisions": revisions()}).json()
    assert plan["sections"] == ["hero"]
    assert snapshots == original
    url = BAR + "/publish-plans/" + plan["id"] + "/publish"
    key = {"Idempotency-Key": str(uuid4())}
    assert client.post(url, headers=key | {"X-Booking-CSRF": "invalid"}).status_code == 403
    assert client.post(url, headers=key).status_code == 503
    assert calls == ["beer-bar"]
    with Session(engine) as db:
        assert db.get(CmsPublication, UUID(plan["id"])).state == "prepared"
    assert snapshots["beer-bar"]["name"] == "Заголовок CMS-07"
    assert snapshots["beer-bar"]["contacts"] == original["beer-bar"]["contacts"]
    assert snapshots["restaurant"] == original["restaurant"]
    cms_publications.reconcile_pending()
    confirmed = client.post(url, headers=key)
    assert confirmed.status_code == 200 and confirmed.json()["version"] == plan["version"]
    assert calls == ["beer-bar"]
    with Session(engine) as db:
        assert db.get(CmsPublication, UUID(plan["id"])).state == "committed"
    assert client.get(history).json()["changed"] == ["contacts"]
    assert client.post(RESTAURANT + "/publications/" + plan["version"] + "/restore",
                       json={"revisions": revisions()}).status_code in {404, 409}
    restore = client.post(history + "/v1/restore", json={"revisions": revisions()})
    assert restore.status_code == 200
    assert load(client)["hero"]["data"]["name"] == original["beer-bar"]["name"]
    assert snapshots["beer-bar"]["name"] == "Заголовок CMS-07"
    backup = client.get(history).json()["backups"][0]["id"]
    assert client.post(history + "/" + backup + "/restore", json={"revisions": revisions()}).status_code == 200
    assert load(client)["contacts"]["data"]["address"] == "Не публикуем"


@database
def test_publication_rejects_stale_confirmation(editors, monkeypatch):
    client, _ = editors
    snapshot = cms.source("beer-bar")

    def writer(site, action="", data=None):
        assert site == "beer-bar"
        if action == "/plan":
            return snapshot | data["draft"]["hero"]
        assert action == ""
        return snapshot

    monkeypatch.setattr(cms_publications, "writer", writer)
    load(client)
    edit(client, "hero", 0, name="Первый вариант").raise_for_status()
    revisions = {k: v["revision"] for k, v in load(client).items()}
    plan = client.post(BAR + "/publish-plans", json={"sections": ["hero"], "revisions": revisions}).json()
    edit(client, "hero", 1, name="Другая редакция").raise_for_status()
    result = client.post(BAR + "/publish-plans/" + plan["id"] + "/publish",
                         headers={"Idempotency-Key": str(uuid4())})
    assert result.status_code == 409
    assert result.json()["detail"]["code"] == "cms_publication_stale"


@database
@pytest.mark.skipif(not os.getenv("CMS_PUBLICATION_TEST_WRITER"), reason="requires isolated writer and Astro")
def test_real_publication_recovery_from_lost_receipt(editors, monkeypatch):
    client, _ = editors
    publisher = os.environ["CMS_PUBLICATION_TEST_WRITER"]
    preview = os.environ["CMS_PUBLICATION_TEST_SSR"]
    lost = True

    def request(container, port, path, data=None, *, html=False):
        script = """
import { readFileSync } from 'node:fs';
const {port, path, data} = JSON.parse(readFileSync(0, 'utf8'));
const response = await fetch('http://127.0.0.1:' + port + path, data === null ? {} : {
  method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data)
});
if (!response.ok) throw Error('HTTP ' + response.status);
process.stdout.write(await response.text());
"""
        result = run(
            ["docker", "exec", "-i", container, "node", "--input-type=module", "-e", script],
            input=json.dumps({"path": path, "port": port, "data": data}),
            text=True, encoding="utf-8", capture_output=True, check=True, timeout=30,
        )
        return result.stdout if html else json.loads(result.stdout)

    def writer(site, action="", data=None):
        nonlocal lost
        result = request(publisher, 4191, "/internal/publication/" + cms.SITES[site] + action, data)
        if action == "/activate" and lost:
            lost = False
            raise cms.error(503, "cms_publisher", "ACK lost after durable activation")
        return result

    def served(key):
        return request(preview, 4188, "/internal/snapshot/" + key)

    def html(key, venue):
        snapshot = served(key)
        prefix = ROOT + "/" + venue + "/previews/00000000-0000-0000-0000-000000000000"
        return request(preview, 4188, "/internal/render/" + key + "/home",
                       {"published": snapshot, "draft": cms.initial(snapshot), "prefix": prefix}, html=True)

    monkeypatch.setattr(cms, "source", lambda site: served(cms.SITES[site]))
    monkeypatch.setattr(cms_publications, "writer", writer)
    rows = load(client)
    other_venue = served("italia")
    title = "Synthetic CMS title after reconciliation"
    edit(client, "hero", rows["hero"]["revision"], name=title).raise_for_status()
    assert title not in html("bar", "beer-bar")
    revisions = {k: v["revision"] for k, v in load(client).items()}
    plan = client.post(BAR + "/publish-plans", json={"sections": ["hero"], "revisions": revisions}).json()
    path = BAR + "/publish-plans/" + plan["id"] + "/publish"
    key = {"Idempotency-Key": str(uuid4())}
    assert client.post(path, headers=key).status_code == 503
    with Session(engine) as db:
        assert db.get(CmsPublication, UUID(plan["id"])).state == "prepared"
    assert title in html("bar", "beer-bar")
    assert served("italia") == other_venue
    cms_publications.reconcile_pending()
    confirmed = client.post(path, headers=key)
    assert confirmed.status_code == 200 and confirmed.json()["version"] == plan["version"]
    assert title in html("bar", "beer-bar")


@database
def test_chooser_scope_authorization_conflict_and_restore(editors, monkeypatch):
    client, waiter = editors
    root = "/api/v1/cms/chooser"
    original = {"id": "chooser", "version": "v1", "title": "Сохранённый заголовок"}
    current = deepcopy(original)
    history = []

    def publisher(action="", data=None):
        nonlocal current
        if not action:
            return {"snapshot": current, "persisted": bool(history), "history": list(history)}
        if action in {"/validate", "/plan"}:
            return data["snapshot"]
        assert action == "/activate"
        history.insert(0, deepcopy(current))
        current = data["snapshot"]
        return current

    monkeypatch.setattr(cms_chooser, "publisher", publisher)
    try:
        assert waiter.get(root + "/draft").status_code == 403
        assert waiter.get("/api/v1/cms/sites/chooser/media").status_code == 403
        draft = client.get(root + "/draft").json()
        assert draft == {"revision": 0, "snapshot": original}
        changed = original | {"title": "Обновлённый заголовок"}
        updated = client.patch(root + "/draft", json={"revision": 0, "snapshot": changed}).json()
        assert updated == {"revision": 1, "snapshot": changed}
        assert client.patch(root + "/draft", json=draft).status_code == 409
        assert client.post(root + "/publish", json=updated).json()["version"] == "v2"
        restored = client.post(root + "/restore", json={"revision": 1, "version": "v1"}).json()
        assert restored["snapshot"] == original
        assert client.get(root + "/publication").json()["snapshot"]["version"] == "v2"
    finally:
        with Session(engine) as db, db.begin():
            db.execute(delete(cms_chooser.ChooserPublication))
            db.execute(delete(cms_chooser.ChooserAudit))
            db.execute(delete(cms_chooser.ChooserDraft))


@database
@pytest.mark.parametrize("failure", ["lost_reply", "audit_insert"])
def test_chooser_recovers_activated_version_and_audits_once(editors, monkeypatch, failure):
    client, _ = editors
    root = "/api/v1/cms/chooser"
    initial = {"id": "chooser", "version": "v1", "title": "Исходная страница"}
    current = deepcopy(initial)
    activations = []
    requests = []

    def publisher(action="", data=None):
        nonlocal current
        if not action:
            return {"snapshot": current, "persisted": bool(activations), "history": [current, initial]}
        if action in {"/validate", "/plan"}:
            return data["snapshot"]
        assert action == "/activate"
        requests.append(deepcopy(data))
        candidate = data["snapshot"]
        if current == candidate:
            return current
        assert data["baseVersion"] is None and data["baseline"] == initial
        with Session(engine) as db:
            operation = db.get(cms_chooser.ChooserPublication, 1)
            assert operation.state == "prepared"
            assert operation.candidate == candidate
        activations.append(candidate["version"])
        current = deepcopy(candidate)
        if failure == "lost_reply":
            raise cms.error(503, "chooser_unavailable", "Injected lost reply")
        return current

    def audit_failure(_mapper, _connection, audit):
        if audit.action == "published":
            raise IntegrityError("injected audit insert", {}, RuntimeError("interruption"))

    monkeypatch.setattr(cms_chooser, "publisher", publisher)
    try:
        draft = client.get(root + "/draft").json()
        update = client.patch(root + "/draft", json=draft | {
            "snapshot": initial | {"title": "Новая страница"},
        }).json()
        if failure == "audit_insert":
            event.listen(cms_chooser.ChooserAudit, "before_insert", audit_failure)
            try:
                with pytest.raises(IntegrityError, match="injected audit insert"):
                    client.post(root + "/publish", json=update)
            finally:
                event.remove(cms_chooser.ChooserAudit, "before_insert", audit_failure)
        else:
            assert client.post(root + "/publish", json=update).status_code == 503
        assert activations == ["v2"]
        with Session(engine) as db:
            assert db.get(cms_chooser.ChooserPublication, 1).state == "prepared"
            assert db.scalars(select(cms_chooser.ChooserAudit)
                              .where(cms_chooser.ChooserAudit.action == "published")).all() == []

        if failure == "lost_reply":
            cms_chooser.reconcile_pending()
        assert client.post(root + "/publish", json=update).json() == current
        assert requests == [requests[0], requests[0]]
        assert activations == ["v2"]
        with Session(engine) as db:
            operation = db.get(cms_chooser.ChooserPublication, 1)
            assert operation.state == "committed"
            assert operation.candidate == current
            audits = db.scalars(select(cms_chooser.ChooserAudit)
                                .where(cms_chooser.ChooserAudit.action == "published")).all()
            assert [(item.version, item.revision, item.actor) for item in audits] == [("v2", 1, ACTORS[0])]

        assert client.post(root + "/restore", json={"revision": 1, "version": "v1"}).json()["snapshot"] == initial
        assert client.get(root + "/publication").json()["snapshot"] == current
        assert client.post(root + "/publish", json=update).json() == current
        assert len(requests) == 2
    finally:
        with Session(engine) as db, db.begin():
            db.execute(delete(cms_chooser.ChooserPublication))
            db.execute(delete(cms_chooser.ChooserAudit))
            db.execute(delete(cms_chooser.ChooserDraft))


@database
def test_excel_apply_is_scoped_atomic_and_rejects_stale_preview(editors):
    client, waiter = editors
    rows = load(client)
    stock = categories_adapter.validate_python(rows["menuCatalog"]["data"]["categories"])
    changed = deepcopy(stock)
    item = next(item for group in changed for item in group["items"])
    item["title"] += " Excel"
    data = workbook_bytes(changed)
    path = BAR + "/catalog/menuCatalog/excel"
    preview_path = path + "/preview?mode=merge"
    apply_path = path + "/apply?mode=merge"
    assert waiter.post(preview_path, content=data).status_code == 403
    plan = client.post(preview_path, content=data)
    assert plan.status_code == 200 and plan.json()["changed"] == 1, plan.text
    token = {"X-CMS-Excel-Preview": plan.json()["token"]}
    assert client.post(apply_path.replace(BAR, RESTAURANT), headers=token, content=data).status_code == 409
    assert client.post(apply_path, headers=token, content=data + b"x").status_code == 409
    saved = client.post(apply_path, headers=token, content=data)
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["categories"] == changed
    assert client.post(apply_path, headers=token, content=data).status_code == 409
    again = client.post(preview_path, content=data).json()
    assert again["new"] == 0 and again["changed"] == 0
    applied = client.post(apply_path, headers={"X-CMS-Excel-Preview": again["token"]}, content=data)
    assert applied.json()["revision"] == saved.json()["revision"]
