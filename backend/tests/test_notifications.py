import asyncio
import os
from datetime import UTC, datetime, time, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from aiogram import Bot
from aiogram.enums import ParseMode
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import SESSION_NAME, serializer
from app.booking_models import NotificationJob, Reservation, VenueRecord
from app.bootstrap import main as bootstrap_owner
from app.bot import confirm_in_chat
from app.db import Staff, engine
from app.main import app
from app.notification_settings import DEFAULT_FLAGS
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
        assert [button.text for button in markup.inline_keyboard[0]] == ["Открыть бронь", "Подтвердить"]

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
    defaults = DEFAULT_FLAGS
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
    assert [call.args[1].splitlines()[0] for call in telegram.send_message.await_args_list] == [
        "<b>🔴 Бронь отменена</b>",
    ]

    settings["booking_notifications"]["confirmed"] = True
    updated = admin.patch(base + "/settings", json=settings)
    assert updated.status_code == 200
    settings = updated.json()
    legacy_settings = {
        key: value for key, value in settings.items() if key != "booking_notifications"
    }
    response = admin.patch(base + "/settings", json=legacy_settings).json()
    assert response["booking_notifications"]["confirmed"] is True
    assert waiter.patch(path, json={"version": 5, "status": "confirmed"}).status_code == 200
    event_key = f"event:{booking_id}:6"
    with Session(engine) as session:
        event = session.get(NotificationJob, event_key)
        assert event is not None and not event.finished and event.event_kind == "confirmed"
    settings["booking_notifications"]["confirmed"] = False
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
    telegram.send_message.assert_awaited_once()
    call = telegram.send_message.await_args
    assert call.args[0] == (-10002 if change == "chat" else -10001)
    assert call.args[1].startswith("<b>🟢 Новая бронь</b>\n\nТест")
    assert f"<b>{fields['time']}</b>" in call.args[1]
    assert f"{fields['name']} · {fields['count']}" in call.args[1]
    assert call.kwargs["parse_mode"] == ParseMode.HTML
    assert [button.text for button in call.kwargs["reply_markup"].inline_keyboard[0]] == (
        ["Открыть бронь"] if change == "confirm" else ["Открыть бронь", "Подтвердить"]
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
    telegram.send_message.assert_awaited_once()
    call = telegram.send_message.await_args
    assert "<b>✅ Бронь подтверждена</b>" in call.args[1]
    assert "<b>19:30</b>" in call.args[1] and "Новое имя · 4 гостя" in call.args[1]
    assert [btn.text for btn in call.kwargs["reply_markup"].inline_keyboard[0]] == ["Открыть бронь"]


@pytest.mark.parametrize(("state", "title"), [
    ("cancelled", "🔴 Бронь отменена"),
    ("arrived", "🟢 Гости пришли"),
    ("no_show", "🟡 Гости не пришли"),
])
def test_current_status_events_preserve_the_transition(event_booking, state, title) -> None:
    client, venue_id, base, booking_id, _ = event_booking
    path = f"{base}/reservations/{booking_id}"
    assert client.patch(path, json={"version": 1, "status": state}).status_code == 200
    telegram = Mock(spec=Bot)
    telegram.send_message = AsyncMock(return_value=SimpleNamespace(message_id=904))
    asyncio.run(process(telegram, "booking_test_bot", f"event:{booking_id}:2", venue_id))
    telegram.send_message.assert_awaited_once_with(
        -10001, f"<b>{title}</b>\n\nТест\n\n3 декабря, пятница · <b>18:15</b>\n\nТестовый гость · 2 гостя",
        parse_mode=ParseMode.HTML, reply_markup=None,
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
    assert telegram.send_message.await_args.args[0] == -10002
    assert "<b>20:00</b>\n\nТестовый гость · 5 гостей" in telegram.send_message.await_args.args[1]


def test_changes_deletion_and_legacy_queue(event_booking) -> None:
    client, venue_id, base, booking_id, fields = event_booking
    path = f"{base}/reservations/{booking_id}"
    telegram = Mock(spec=Bot, send_message=AsyncMock(return_value=SimpleNamespace(message_id=910)))
    assert client.patch(path, json={"version": 1, "fields": {**fields, "comment": "Скрыто"}}).status_code == 200
    with Session(engine) as session:
        assert session.get(NotificationJob, f"event:{booking_id}:2") is None
    assert client.patch(path, json={
        "version": 2, "status": "confirmed",
        "fields": {**fields, "count": 7, "time": "19:15", "phone": "+70000000124", "comment": "Скрыто"},
    }).status_code == 200
    asyncio.run(process(telegram, "booking_test_bot", f"event:{booking_id}:3", venue_id))
    body = telegram.send_message.await_args.args[1]
    assert body.startswith("<b>✅ Бронь подтверждена</b>")
    assert "<s>18:15</s> → <b>19:15</b>" in body and "<s>2</s> → <b>7</b>" in body
    assert "Контактные данные изменены" in body and "+7000" not in body and "Скрыто" not in body
    assert client.patch(path, json={"version": 3, "status": "new"}).status_code == 200
    with Session(engine) as session, session.begin():
        pending = session.get_one(NotificationJob, f"event:{booking_id}:4")
        pending.event_kind = "status_changed"
        pending.event_text = "<untrusted>+70000000124</untrusted>"
    asyncio.run(process(telegram, "booking_test_bot", f"event:{booking_id}:4", venue_id))
    assert "Бронь снова ожидает подтверждения" in telegram.send_message.await_args.args[1]
    assert telegram.send_message.await_args.kwargs["reply_markup"].inline_keyboard[0][1].text == "Подтвердить"
    assert client.delete(path + "?version=4").status_code == 204
    asyncio.run(process(telegram, "booking_test_bot", f"delete:{booking_id}:4", venue_id))
    call = telegram.send_message.await_args
    assert "Бронь удалена" in call.args[1] and "7 гостей" in call.args[1]
    assert call.kwargs["reply_markup"] is None
    assert telegram.send_message.await_count == 3


def test_event_interval_notifications_and_current_overlap(event_booking) -> None:
    client, venue_id, base, booking_id, _ = event_booking
    path = base + "/closures"
    telegram = Mock(spec=Bot, send_message=AsyncMock(return_value=SimpleNamespace(message_id=911)))
    fields = {
        "title": "Событие <&>", "starts_at": "2038-12-03T18:00:00",
        "ends_at": "2038-12-04T01:00:00", "acknowledged": [f"{booking_id}:1"],
    }
    response = client.post(path, json=fields)
    assert response.status_code == 201
    id_ = response.json()["id"]
    asyncio.run(process(telegram, "booking_test_bot", f"closure:{id_}:1", venue_id))
    body = telegram.send_message.await_args.args[1]
    assert "Событие &lt;&amp;&gt;" in body and "1 бронь" in body and "следующего дня" in body
    response = client.patch(path + "/" + id_, json={**fields, "ends_at": "2038-12-04T02:00:00", "version": 1})
    assert response.status_code == 200
    asyncio.run(process(telegram, "booking_test_bot", f"closure:{id_}:2", venue_id))
    assert "<s>01:00</s> → <b>02:00</b>" in telegram.send_message.await_args.args[1]
    assert client.delete(path + "/" + id_ + "?version=2").status_code == 204
    asyncio.run(process(telegram, "booking_test_bot", f"closure:{id_}:3", venue_id))
    assert "Бронирование открыто" in telegram.send_message.await_args.args[1]
    assert telegram.send_message.await_count == 3


def test_reminders_resume_without_repeating_delivered_job(event_booking) -> None:
    client, venue_id, base, booking_id, _ = event_booking
    key = f"booking:{booking_id}:1"
    with Session(engine) as session, session.begin():
        session.get_one(NotificationJob, key).due_at = datetime.now(UTC)
    settings = client.get(base + "/settings").json()
    settings["booking_notifications"]["reminder"] = False
    result = client.patch(base + "/settings", json=settings)
    assert result.status_code == 200
    telegram = Mock(spec=Bot, send_message=AsyncMock(return_value=SimpleNamespace(message_id=912)))
    asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    telegram.send_message.assert_not_awaited()
    settings = result.json()
    settings["booking_notifications"]["reminder"] = True
    assert client.patch(base + "/settings", json=settings).status_code == 200
    for _ in range(2):
        asyncio.run(process(telegram, "booking_test_bot", key, venue_id))
    telegram.send_message.assert_awaited_once()
    assert "3 декабря, пятница" in telegram.send_message.await_args.args[1]


def test_confirm_button_preserves_security_and_idempotency(event_booking) -> None:
    _, venue_id, _, booking_id, _ = event_booking
    assert confirm_in_chat(999999, -10001, booking_id, 1) == "Нет доступа"
    assert confirm_in_chat(631, -10002, booking_id, 1) != "Подтверждена"
    assert confirm_in_chat(631, -10001, booking_id, 2) != "Подтверждена"
    for _ in range(2):
        assert confirm_in_chat(631, -10001, booking_id, 1) == "Подтверждена"
    with Session(engine) as session:
        assert session.get_one(Reservation, booking_id).version == 2
        assert session.get_one(NotificationJob, f"event:{booking_id}:2").venue_id == venue_id


@pytest.mark.parametrize(("second", "confirmed", "expected"), [
    ("confirmed", False, ["changed"]),
    ("confirmed", True, ["changed", "confirmed"]),
    ("arrived", True, ["changed", "arrived"]),
    ("comment", False, ["changed"]),
    ("time", False, ["later"]),
    ("cancelled", False, ["cancelled"]),
    ("deleted", False, ["deleted"]),
])
def test_edits_and_transitions_are_independently_current(event_booking, second, confirmed, expected) -> None:
    client, venue, base, booking_id, fields = event_booking
    settings = client.get(base + "/settings").json()
    settings["booking_notifications"]["confirmed"] = confirmed
    assert client.patch(base + "/settings", json=settings).status_code == 200
    path = f"{base}/reservations/{booking_id}"
    edited = {**fields, **({"count": 7} if second == "arrived" else {"time": "19:00"})}
    assert client.patch(path, json={"version": 1, "fields": edited}).status_code == 200
    if second == "deleted":
        assert client.delete(path + "?version=2").status_code == 204
        following = f"delete:{booking_id}:2"
    else:
        body = {"fields": {**edited, "comment": "private-comment"}} if second == "comment" else (
            {"fields": {**edited, "time": "20:00"}} if second == "time" else {"status": second}
        )
        assert client.patch(path, json={"version": 2, **body}).status_code == 200
        following = f"event:{booking_id}:3"
    transport = Mock(spec=Bot, send_message=AsyncMock(return_value=SimpleNamespace(message_id=925)))
    for key in (f"event:{booking_id}:2", following, following, f"event:{booking_id}:2"):
        asyncio.run(process(transport, "booking_test_bot", key, venue))
    messages = [call.args[1] for call in transport.send_message.await_args_list]
    assert len(messages) == len(expected)
    for name, message in zip(expected, messages):
        assert "private-comment" not in message and "+7000" not in message
        if name == "changed":
            assert "Бронь изменена" in message
            assert ("<s>2</s> → <b>7</b>" if second == "arrived" else "<s>18:15</s> → <b>19:00</b>") in message
        elif name == "later":
            assert "<s>19:00</s> → <b>20:00</b>" in message
        else:
            assert {"confirmed": "Бронь подтверждена", "arrived": "Гости пришли",
                    "cancelled": "Бронь отменена", "deleted": "Бронь удалена"}[name] in message
    if second == "confirmed":
        for call in transport.send_message.await_args_list:
            assert [b.text for b in call.kwargs["reply_markup"].inline_keyboard[0]] == ["Открыть бронь"]


@pytest.mark.parametrize("disabled", [None, "confirmed", "changed"])
def test_combined_job_survives_disabling_one_category(event_booking, disabled) -> None:
    client, venue, base, booking_id, fields = event_booking
    response = client.patch(f"{base}/reservations/{booking_id}", json={
        "version": 1, "fields": {**fields, "time": "19:00"}, "status": "confirmed",
    })
    assert response.status_code == 200
    if disabled:
        settings = client.get(base + "/settings").json()
        settings["booking_notifications"][disabled] = False
        assert client.patch(base + "/settings", json=settings).status_code == 200
    transport = Mock(spec=Bot, send_message=AsyncMock(return_value=SimpleNamespace(message_id=926)))
    key = f"event:{booking_id}:2"
    for _ in range(2):
        asyncio.run(process(transport, "booking_test_bot", key, venue))
    transport.send_message.assert_awaited_once()
    message = transport.send_message.await_args.args[1]
    assert ("Бронь изменена" if disabled == "confirmed" else "Бронь подтверждена") in message
    assert ("<s>18:15</s> → <b>19:00</b>" in message) == (disabled != "changed")


def test_retry_of_old_edit_skips_values_after_second_move(event_booking) -> None:
    client, venue, base, booking_id, fields = event_booking
    path = f"{base}/reservations/{booking_id}"
    assert client.patch(path, json={"version": 1, "fields": {**fields, "time": "19:00"}}).status_code == 200
    transport = Mock(spec=Bot, send_message=AsyncMock(side_effect=[
        TimeoutError(), SimpleNamespace(message_id=927),
    ]))
    old = f"event:{booking_id}:2"
    asyncio.run(process(transport, "booking_test_bot", old, venue))
    assert client.patch(path, json={"version": 2, "fields": {**fields, "time": "20:00"}}).status_code == 200
    with Session(engine) as session, session.begin():
        session.get_one(NotificationJob, old).due_at = datetime.now(UTC)
    asyncio.run(process(transport, "booking_test_bot", old, venue))
    asyncio.run(process(transport, "booking_test_bot", f"event:{booking_id}:3", venue))
    assert transport.send_message.await_count == 2
    assert "<s>19:00</s> → <b>20:00</b>" in transport.send_message.await_args.args[1]
