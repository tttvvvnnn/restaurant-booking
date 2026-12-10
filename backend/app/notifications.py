import asyncio
import logging
import os
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from aiogram import Bot
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.exceptions import (
    TelegramAPIError,
    TelegramBadRequest,
    TelegramForbiddenError,
    TelegramRetryAfter,
)
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.booking import (
    ACTIVE,
    BOOKING_EVENT_TITLES,
    REMIND,
    STATUS_LABELS,
    booking_event_key,
    booking_event_text,
    day_entries,
    local_start,
    serialize,
)
from app.booking_models import AuditEvent, NotificationJob, Reservation, VenueRecord
from app.db import engine

logger = logging.getLogger(__name__)
CLAIM_DURATION = timedelta(seconds=60)


@dataclass(frozen=True)
class Delivery:
    claim_id: UUID
    chat_id: int
    text: str
    markup: InlineKeyboardMarkup | None = None
    more: bool = False


def schedule_digests(now: datetime) -> None:
    with Session(engine) as session, session.begin():
        ids = list(session.scalars(select(VenueRecord.id).order_by(VenueRecord.id)))
        for venue_id in ids:
            venue = session.get(VenueRecord, venue_id, with_for_update=True)
            if not venue or not venue.chat_id:
                continue
            today = now.astimezone(ZoneInfo(venue.timezone)).date()
            due = datetime.combine(today, venue.digest_at, ZoneInfo(venue.timezone))
            if due > now:
                continue
            key = f"digest:{venue.id}:{today}"
            if session.get(NotificationJob, key) is None:
                session.add(NotificationJob(
                    key=key, venue_id=venue.id, digest_date=today,
                    due_at=due, attempts=0, finished=False,
                ))


def candidates(now: datetime) -> list[tuple[str, str]]:
    with Session(engine) as session:
        rows = session.execute(
            select(NotificationJob.key, NotificationJob.venue_id)
            .join(VenueRecord, VenueRecord.id == NotificationJob.venue_id)
            .where(NotificationJob.finished.is_(False), NotificationJob.due_at <= now,
                   or_(NotificationJob.claim_until.is_(None), NotificationJob.claim_until <= now),
                   VenueRecord.chat_id.is_not(None))
            .order_by(NotificationJob.due_at).limit(30)
        )
        return [(key, venue_id) for key, venue_id in rows]


def digest_chunks(session: Session, venue: VenueRecord, today: date) -> list[str]:
    entries = [b for b in day_entries(session, venue, today) if b.status in ACTIVE]
    title = f"{venue.name} · {today:%d.%m.%Y}"
    if not entries:
        return [title + "\nСегодня бронирований нет"]
    rows = [f"{local_start(venue, b):%H:%M} · {b.name} · гостей: {b.count}" for b in entries]
    header = f"{title}\nБронирований: {len(entries)} · гостей: {sum(b.count for b in entries)}"
    return ["\n".join([header, *rows[offset:offset + 16]]) for offset in range(0, len(rows), 16)]


def reminder_markup(
    username: str, venue: VenueRecord, booking: Reservation,
) -> InlineKeyboardMarkup:
    buttons = [InlineKeyboardButton(
        text="Открыть бронь", url=f"https://t.me/{username}?startapp={venue.id}_{booking.id}",
    )]
    if booking.status == "new":
        buttons.append(InlineKeyboardButton(
            text="Подтвердить", callback_data=f"confirm:{booking.id}:{booking.schedule_version}",
        ))
    return InlineKeyboardMarkup(inline_keyboard=[buttons])


def current_event_text(
    session: Session, venue: VenueRecord, job: NotificationJob, now: datetime,
) -> str | None:
    kind = job.event_kind
    if kind is None or kind not in BOOKING_EVENT_TITLES or not venue.booking_notifications.get(kind, False):
        return None
    booking = session.get(Reservation, job.reservation_id) if job.reservation_id else None
    if booking is None or booking.deleted or booking.venue_id != venue.id:
        return None
    if kind == "created":
        if booking.status not in REMIND or booking.starts_at <= now:
            return None
        return booking_event_text(venue, serialize(venue, booking), kind, None)

    # Field edits keep the latest transition valid. A newer transition retires it even
    # when the booking has since returned to the old target status.
    transition = session.scalar(select(AuditEvent).where(
        AuditEvent.reservation_id == booking.id,
        AuditEvent.action == "updated",
        AuditEvent.before["status"].as_string() != AuditEvent.after["status"].as_string(),
    ).order_by(AuditEvent.id.desc()).limit(1))
    if transition is None or transition.after.get("status") != booking.status:
        return None
    previous_status = transition.before.get("status")
    version = transition.after.get("version")
    if (not isinstance(previous_status, str) or previous_status not in STATUS_LABELS or
        not isinstance(version, int) or job.key != booking_event_key(booking.id, version)):
        return None
    return booking_event_text(venue, serialize(venue, booking), kind, previous_status)


def claim_delivery(username: str, key: str, venue_id: str) -> Delivery | None:
    now = datetime.now(UTC)
    with Session(engine) as session, session.begin():
        venue = session.get(VenueRecord, venue_id, with_for_update=True)
        if not venue or not venue.chat_id:
            return None
        job = session.get(NotificationJob, key, with_for_update=True)
        if (not job or job.venue_id != venue_id or job.finished or job.due_at > now or
            (job.claim_until is not None and job.claim_until > now)):
            return None
        claim_id = uuid4()
        if job.event_kind is not None:
            event_text = current_event_text(session, venue, job, now)
            if event_text is None:
                job.finished = True
                return None
            delivery = Delivery(claim_id, venue.chat_id, event_text)
        elif job.digest_date is not None:
            today = now.astimezone(ZoneInfo(venue.timezone)).date()
            if job.digest_date != today:
                job.finished = True
                job.digest_chunks = None
                return None
            due = datetime.combine(today, venue.digest_at, ZoneInfo(venue.timezone))
            if due > now:
                job.due_at = due
                return None
            if job.digest_chunks is None or job.digest_chat_id != venue.chat_id:
                job.digest_chunks = digest_chunks(session, venue, today)
                job.digest_chat_id = venue.chat_id
                job.digest_offset = 0
            offset = job.digest_offset or 0
            chunks = job.digest_chunks
            delivery = Delivery(
                claim_id, venue.chat_id, chunks[offset], more=offset + 1 < len(chunks),
            )
        else:
            booking = session.get(Reservation, job.reservation_id) if job.reservation_id else None
            if (booking is None or booking.deleted or booking.status not in REMIND or
                booking.schedule_version != job.schedule_version or booking.starts_at <= now):
                job.finished = True
                return None
            delivery = Delivery(
                claim_id, venue.chat_id,
                f"{venue.name} · {local_start(venue, booking):%d.%m %H:%M}\n"
                f"{booking.name} · гостей: {booking.count}",
                reminder_markup(username, venue, booking),
            )
        job.claim_id = claim_id
        job.claim_until = now + CLAIM_DURATION
        return delivery


def record_delivery(
    key: str, delivery: Delivery, *, message_id: int | None = None,
    retry_after: int = 0, rejected: bool = False,
) -> bool:
    with Session(engine) as session, session.begin():
        job = session.get(NotificationJob, key, with_for_update=True)
        if not job or job.claim_id != delivery.claim_id:
            return False
        job.claim_id = None
        job.claim_until = None
        if message_id is None:
            job.attempts += 1
            delay = 900 if rejected else max(retry_after, min(300, 10 * job.attempts))
            job.due_at = max(job.due_at, datetime.now(UTC) + timedelta(seconds=delay))
            return False

        job.sent_messages = [*(job.sent_messages or []), {
            "chat_id": delivery.chat_id, "message_id": message_id,
        }]
        if delivery.more:
            job.digest_offset = (job.digest_offset or 0) + 1
        else:
            job.finished = True
            job.digest_chunks = None
        return delivery.more


async def process(bot: Bot, username: str, key: str, venue_id: str) -> None:
    while True:
        delivery = await asyncio.to_thread(claim_delivery, username, key, venue_id)
        if delivery is None:
            return
        try:
            message = await bot.send_message(
                delivery.chat_id, delivery.text, reply_markup=delivery.markup,
            )
        except (TelegramForbiddenError, TelegramBadRequest):
            await asyncio.to_thread(record_delivery, key, delivery, rejected=True)
            logger.warning("Telegram rejected a notification to venue %s", venue_id)
            return
        except (TelegramAPIError, TimeoutError) as error:
            delay = error.retry_after if isinstance(error, TelegramRetryAfter) else 0
            await asyncio.to_thread(record_delivery, key, delivery, retry_after=delay)
            logger.warning("Telegram notification will retry for venue %s", venue_id)
            return
        else:
            more = await asyncio.to_thread(
                record_delivery, key, delivery, message_id=message.message_id,
            )
            if not more:
                return


async def main() -> None:
    logging.basicConfig(level=logging.INFO)
    async with Bot(os.environ["BOT_TOKEN"], session=AiohttpSession(timeout=10)) as bot:
        username = (await bot.get_me()).username
        if not username:
            raise RuntimeError("The Telegram bot needs a username")
        while True:
            now = datetime.now(UTC)
            await asyncio.to_thread(schedule_digests, now)
            for key, venue_id in await asyncio.to_thread(candidates, now):
                await process(bot, username, key, venue_id)
            await asyncio.sleep(10)


if __name__ == "__main__":
    asyncio.run(main())
