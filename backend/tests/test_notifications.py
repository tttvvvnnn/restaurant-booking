import asyncio
import os
from datetime import UTC, datetime, time, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from aiogram import Bot
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking_models import NotificationJob, Reservation, VenueRecord
from app.bootstrap import main as bootstrap_owner
from app.db import Staff, engine
from app.main import app
from app.notifications import process

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires migrated PostgreSQL",
)


def new_venue(session: Session) -> VenueRecord:
    venue = VenueRecord(
        id=f"test-{uuid4().hex[:12]}", name="Тест", timezone="UTC", hours=[None] * 7,
        step=15, chat_id=-10001, digest_at=time(0), reminder_minutes=30,
    )
    session.add(venue)
    session.flush()
    return venue


@pytest.mark.parametrize("event", [False, True])
def test_slow_telegram_does_not_block_booking_update(
    monkeypatch: pytest.MonkeyPatch, event: bool,
) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "501")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    booking_id = uuid4()
    key = f"{'event' if event else 'booking'}:{booking_id}:1"
    now = datetime.now(UTC)
    with Session(engine) as session, session.begin():
        venue = new_venue(session)
        venue_id = venue.id
        venue.booking_notifications = {"created": event}
        session.add(Reservation(
            id=booking_id, venue_id=venue_id, starts_at=now + timedelta(minutes=5),
            name="Тестовый гость", phone="+70000000123", count=2, comment="", status="new",
            created_by=501, created_at=now, version=1, schedule_version=1, deleted=False,
        ))
        session.flush()
        session.add(NotificationJob(
            key=key, venue_id=venue_id, reservation_id=booking_id, schedule_version=1,
            due_at=now, attempts=0, finished=False, event_kind="created" if event else None,
        ))

    client = TestClient(app)
    client.cookies.set(SESSION_NAME, serializer().dumps(501))

    async def scenario() -> None:
        sending = asyncio.Event()
        release = asyncio.Event()

        async def send_message(*args: object, **kwargs: object) -> SimpleNamespace:
            sending.set()
            await release.wait()
            return SimpleNamespace(message_id=701)

        telegram = Mock(spec=Bot)
        telegram.send_message = AsyncMock(side_effect=send_message)
        worker = asyncio.create_task(process(telegram, "booking_test_bot", key, venue_id))
        try:
            await asyncio.wait_for(sending.wait(), 5)
            await asyncio.wait_for(process(telegram, "booking_test_bot", key, venue_id), 5)
            response = await asyncio.wait_for(asyncio.to_thread(
                client.patch, f"/api/v1/venues/{venue_id}/reservations/{booking_id}",
                json={"version": 1, "status": "confirmed"},
            ), 5)
            assert response.status_code == 200
        finally:
            release.set()
            await worker
        telegram.send_message.assert_awaited_once()
        markup = telegram.send_message.await_args.kwargs["reply_markup"]
        if event:
            assert markup is None
        else:
            assert [button.text for button in markup.inline_keyboard[0]] == [
                "Открыть бронь", "Подтвердить",
            ]

    asyncio.run(scenario())
    with Session(engine) as session:
        job = session.get(NotificationJob, key)
        assert job is not None and job.finished
        assert job.sent_messages == [{"chat_id": -10001, "message_id": 701}]


def test_digest_retry_resumes_from_unsent_part(monkeypatch: pytest.MonkeyPatch) -> None:
    now = datetime(2032, 12, 3, 10, tzinfo=UTC)

    class FrozenTime(datetime):
        @classmethod
        def now(cls, tz: object = None) -> datetime:
            return now

    monkeypatch.setattr("app.notifications.datetime", FrozenTime)
    key = f"digest:test:{uuid4()}"
    with Session(engine) as session, session.begin():
        venue_id = new_venue(session).id
        session.add(NotificationJob(
            key=key, venue_id=venue_id, digest_date=now.date(), due_at=now,
            attempts=0, finished=False, claim_id=uuid4(), claim_until=now - timedelta(seconds=1),
        ))
    monkeypatch.setattr("app.notifications.digest_chunks", lambda *_: ["Часть 1", "Часть 2"])
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(side_effect=[
        SimpleNamespace(message_id=801), TimeoutError(), SimpleNamespace(message_id=802),
    ])

    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    with Session(engine) as session, session.begin():
        job = session.get(NotificationJob, key)
        assert job is not None and not job.finished
        assert job.attempts == 1 and job.due_at > now
        assert job.sent_messages == [{"chat_id": -10001, "message_id": 801}]
        job.due_at = now

    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    assert [call.args[1] for call in telegram.send_message.await_args_list] == [
        "Часть 1", "Часть 2", "Часть 2",
    ]
    with Session(engine) as session:
        job = session.get(NotificationJob, key)
        assert job is not None and job.finished and job.digest_chunks is None
        assert job.sent_messages == [
            {"chat_id": -10001, "message_id": 801},
            {"chat_id": -10001, "message_id": 802},
        ]


def test_booking_event_preferences_and_delivery(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "601")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    with Session(engine) as session, session.begin():
        venue = new_venue(session)
        venue.hours = [{"opens": "12:00", "closes": "00:00"}] * 7
        venue_id = venue.id
        other_venue_id = new_venue(session).id
        session.add(Staff(telegram_id=602, role="waiter", active=True))

    admin = TestClient(app)
    admin.cookies.set(SESSION_NAME, serializer().dumps(601))
    waiter = TestClient(app)
    waiter.cookies.set(SESSION_NAME, serializer().dumps(602))
    base = f"/api/v1/venues/{venue_id}"
    settings = admin.get(base + "/settings").json()
    defaults = {"created": False, "status_changed": False, "cancelled": False, "arrived": False}
    assert settings["booking_notifications"] == defaults
    flags = {**defaults, "created": True, "cancelled": True, "arrived": True}
    settings["booking_notifications"] = flags
    assert waiter.patch(base + "/settings", json=settings).status_code == 403
    settings = admin.patch(base + "/settings", json=settings).json()
    assert settings["booking_notifications"] == flags
    other_settings = admin.get(f"/api/v1/venues/{other_venue_id}/settings").json()
    assert other_settings["booking_notifications"] == defaults

    booking_id = uuid4()
    payload = {
        "id": str(booking_id), "date": "2032-12-03", "time": "18:15",
        "name": "Тестовый гость", "phone": "+70000000123", "count": 2,
    }
    assert waiter.post(base + "/reservations", json=payload).status_code == 201
    assert waiter.post(base + "/reservations", json=payload).status_code == 201
    path = f"{base}/reservations/{booking_id}"
    for version, status in enumerate(["confirmed", "arrived", "no_show", "cancelled"], start=1):
        assert waiter.patch(path, json={"version": version, "status": status}).status_code == 200

    with Session(engine) as session:
        events = session.scalars(select(NotificationJob).where(
            NotificationJob.venue_id == venue_id, NotificationJob.event_kind.is_not(None),
        ).order_by(NotificationJob.key)).all()
        assert [event.event_kind for event in events] == ["created", "arrived", "cancelled"]
        keys = [event.key for event in events]

    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(return_value=SimpleNamespace(message_id=901))
    for key in keys:
        asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    assert [call.args[1].split(" · ")[0] for call in telegram.send_message.await_args_list] == [
        "Бронь отменена",
    ]

    settings["booking_notifications"]["status_changed"] = True
    updated = admin.patch(base + "/settings", json=settings)
    assert updated.status_code == 200
    settings = updated.json()
    legacy_settings = {
        key: value for key, value in settings.items() if key != "booking_notifications"
    }
    response = admin.patch(base + "/settings", json=legacy_settings).json()
    assert response["booking_notifications"]["status_changed"] is True
    assert waiter.patch(path, json={"version": 5, "status": "confirmed"}).status_code == 200
    event_key = f"event:{booking_id}:6"
    with Session(engine) as session:
        event = session.get(NotificationJob, event_key)
        assert event is not None and not event.finished and event.event_kind == "status_changed"
    settings["booking_notifications"]["status_changed"] = False
    assert admin.patch(base + "/settings", json=settings).status_code == 200
    asyncio.run(process(telegram, "booking_test_bot", event_key, venue_id))
    assert telegram.send_message.await_count == 1

@pytest.fixture
def event_booking(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("OWNER_TELEGRAM_ID", "631")
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")
    bootstrap_owner()
    with Session(engine) as session, session.begin():
        venue = new_venue(session)
        venue.hours = [{"opens": "12:00", "closes": "00:00"}] * 7
        venue.booking_notifications = dict.fromkeys(("created", "status_changed", "cancelled", "arrived"), True)
        venue_id = venue.id

    client = TestClient(app)
    client.cookies.set(SESSION_NAME, serializer().dumps(631))
    base = f"/api/v1/venues/{venue_id}"
    booking_id = uuid4()
    fields = {
        "date": "2038-12-03", "time": "18:15",
        "name": "Тестовый гость", "phone": "+70000000123", "count": 2,
    }
    assert client.post(base + "/reservations", json={"id": str(booking_id), **fields}).status_code == 201
    return client, venue_id, base, booking_id, fields


@pytest.mark.parametrize("change", ["none", "time", "guest", "comment", "confirm", "chat", "legacy"])
def test_creation_event_uses_current_booking(event_booking, change: str) -> None:
    client, venue_id, base, booking_id, fields = event_booking
    path = f"{base}/reservations/{booking_id}"
    key = f"event:{booking_id}:1"
    if change == "time":
        fields.update(date="2038-12-04", time="20:00")
    elif change == "guest":
        fields.update(name="Другой тестовый гость", count=7)
    elif change == "comment":
        fields["comment"] = "У окна"
    if change in {"time", "guest", "comment"}:
        assert client.patch(path, json={"version": 1, "fields": fields}).status_code == 200
    if change == "confirm":
        assert client.patch(path, json={"version": 1, "status": "confirmed"}).status_code == 200
    if change == "chat":
        settings = client.get(base + "/settings").json()
        assert client.patch(base + "/settings", json={**settings, "chat_id": "-10002"}).status_code == 200
    if change == "legacy":
        with Session(engine) as session, session.begin():
            session.get_one(NotificationJob, key).event_text = "Устаревший текст"
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(return_value=SimpleNamespace(message_id=901))
    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    date_text = datetime.fromisoformat(fields["date"]).strftime("%d.%m.%Y")
    telegram.send_message.assert_awaited_once_with(
        -10002 if change == "chat" else -10001,
        f"Новая бронь · Тест\n{date_text} · {fields['time']}\n{fields['name']} · гостей: {fields['count']}",
        reply_markup=None,
    )


@pytest.mark.parametrize("state", ["cancelled", "deleted", "arrived", "no_show", "elapsed", "disabled"])
def test_obsolete_creation_events_finish_without_delivery(event_booking, state: str) -> None:
    client, venue_id, base, booking_id, _ = event_booking
    path = f"{base}/reservations/{booking_id}"
    key = f"event:{booking_id}:1"
    if state == "deleted":
        assert client.delete(path + "?version=1").status_code == 204
    elif state == "elapsed":
        with Session(engine) as session, session.begin():
            session.get_one(Reservation, booking_id).starts_at = datetime.now(UTC) - timedelta(minutes=1)
    elif state == "disabled":
        with Session(engine) as session, session.begin():
            session.get_one(VenueRecord, venue_id).booking_notifications = {"created": False}
    else:
        assert client.patch(path, json={"version": 1, "status": state}).status_code == 200
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock()
    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    telegram.send_message.assert_not_awaited()
    with Session(engine) as session:
        assert session.get_one(NotificationJob, key).finished


def test_only_latest_status_transition_is_delivered_after_return(event_booking) -> None:
    client, venue_id, base, booking_id, fields = event_booking
    path = f"{base}/reservations/{booking_id}"
    for version, state in enumerate(("confirmed", "cancelled", "new", "confirmed"), start=1):
        assert client.patch(path, json={"version": version, "status": state}).status_code == 200
    assert client.patch(path, json={
        "version": 5, "fields": {**fields, "time": "19:30", "name": "Новое имя", "count": 4},
    }).status_code == 200
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(return_value=SimpleNamespace(message_id=902))
    for version in range(2, 6):
        key = f"event:{booking_id}:{version}"
        with Session(engine) as session, session.begin():
            session.get_one(NotificationJob, key).event_text = "Старый текст очереди"
        asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
        with Session(engine) as session:
            assert session.get_one(NotificationJob, key).finished
    telegram.send_message.assert_awaited_once_with(
        -10001, "Изменён статус брони · Тест\n03.12.2038 · 19:30\nНовое имя · гостей: 4\nНовая → Подтверждена",
        reply_markup=None,
    )


@pytest.mark.parametrize(("state", "title", "target"), [
    ("cancelled", "Бронь отменена", "Отменена"),
    ("arrived", "Гости пришли", "Гости пришли"),
    ("no_show", "Изменён статус брони", "Не пришли"),
])
def test_current_status_events_preserve_the_transition(event_booking, state, title, target) -> None:
    client, venue_id, base, booking_id, _ = event_booking
    path = f"{base}/reservations/{booking_id}"
    assert client.patch(path, json={"version": 1, "status": state}).status_code == 200
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(return_value=SimpleNamespace(message_id=904))
    asyncio.run(process(telegram, "booking_test_bot", f"event:{booking_id}:2", venue_id))
    telegram.send_message.assert_awaited_once_with(
        -10001, f"{title} · Тест\n03.12.2038 · 18:15\nТестовый гость · гостей: 2\nНовая → {target}",
        reply_markup=None,
    )


def test_creation_retry_reloads_booking_and_delivery_chat(event_booking) -> None:
    client, venue_id, base, booking_id, fields = event_booking
    path = f"{base}/reservations/{booking_id}"
    key = f"event:{booking_id}:1"
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(side_effect=[TimeoutError(), SimpleNamespace(message_id=903)])
    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    assert client.patch(path, json={
        "version": 1, "fields": {**fields, "time": "20:00", "count": 5},
    }).status_code == 200
    settings = client.get(base + "/settings").json()
    assert client.patch(base + "/settings", json={**settings, "chat_id": "-10002"}).status_code == 200
    with Session(engine) as session, session.begin():
        pending = session.get_one(NotificationJob, key)
        assert not pending.finished and pending.attempts == 1
        pending.due_at = datetime.now(UTC)
    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    assert telegram.send_message.await_args_list[0].args[0] == -10001
    assert "18:15" in telegram.send_message.await_args_list[0].args[1]
    assert telegram.send_message.await_args.args == (
        -10002, "Новая бронь · Тест\n03.12.2038 · 20:00\nТестовый гость · гостей: 5",
    )
