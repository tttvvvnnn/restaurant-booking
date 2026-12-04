import asyncio
import logging
import os
from datetime import UTC, datetime, timedelta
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
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.booking import ACTIVE, REMIND, day_entries, local_start
from app.booking_models import NotificationJob, Reservation, VenueRecord
from app.db import engine

logger = logging.getLogger(__name__)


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
                   VenueRecord.chat_id.is_not(None))
            .order_by(NotificationJob.due_at).limit(30)
        )
        return [(key, venue_id) for key, venue_id in rows]


async def send_digest(
    bot: Bot, session: Session, venue: VenueRecord, job: NotificationJob, now: datetime,
) -> None:
    assert venue.chat_id is not None
    today = now.astimezone(ZoneInfo(venue.timezone)).date()
    if job.digest_date != today:
        return
    if now < datetime.combine(today, venue.digest_at, ZoneInfo(venue.timezone)):
        return
    entries = [b for b in day_entries(session, venue, today) if b.status in ACTIVE]
    title = f"{venue.name} · {today:%d.%m.%Y}"
    if not entries:
        await bot.send_message(venue.chat_id, title + "\nСегодня броней нет")
        return
    rows = [f"{local_start(venue, b):%H:%M} · {b.name} · гостей: {b.count}" for b in entries]
    header = f"{title}\nБроней: {len(entries)} · гостей: {sum(b.count for b in entries)}"
    for offset in range(0, len(rows), 16):
        await bot.send_message(venue.chat_id, "\n".join([header, *rows[offset:offset + 16]]))


async def send_reminder(
    bot: Bot, username: str, venue: VenueRecord, job: NotificationJob,
    booking: Reservation | None, now: datetime,
) -> None:
    if (booking is None or booking.deleted or booking.status not in REMIND or
        booking.schedule_version != job.schedule_version or booking.starts_at <= now):
        return
    assert venue.chat_id is not None
    buttons = [InlineKeyboardButton(
        text="Открыть бронь", url=f"https://t.me/{username}?startapp={venue.id}_{booking.id}",
    )]
    if booking.status == "new":
        buttons.append(InlineKeyboardButton(
            text="Подтвердить", callback_data=f"confirm:{booking.id}:{booking.schedule_version}",
        ))
    await bot.send_message(
        venue.chat_id,
        f"{venue.name} · {local_start(venue, booking):%d.%m %H:%M}\n"
        f"{booking.name} · гостей: {booking.count}",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=[buttons]),
    )


async def process(bot: Bot, username: str, key: str, venue_id: str) -> None:
    now = datetime.now(UTC)
    with Session(engine) as session, session.begin():
        venue = session.get(VenueRecord, venue_id, with_for_update=True)
        if not venue or not venue.chat_id:
            return
        job = session.get(NotificationJob, key, with_for_update=True)
        if not job or job.finished or job.due_at > now:
            return
        try:
            if job.digest_date:
                due = datetime.combine(job.digest_date, venue.digest_at, ZoneInfo(venue.timezone))
                if due > now:
                    job.due_at = due
                    return
                await send_digest(bot, session, venue, job, now)
            elif job.reservation_id:
                booking = session.get(Reservation, job.reservation_id)
                await send_reminder(bot, username, venue, job, booking, now)
        except (TelegramForbiddenError, TelegramBadRequest):
            job.attempts += 1
            job.due_at = now + timedelta(minutes=15)
            logger.warning("Telegram rejected a notification to venue %s", venue.id)
        except (TelegramAPIError, TimeoutError) as error:
            job.attempts += 1
            delay = error.retry_after if isinstance(error, TelegramRetryAfter) else 0
            job.due_at = now + timedelta(seconds=max(delay, min(300, 10 * job.attempts)))
            logger.warning("Telegram notification will retry for venue %s", venue.id)
        else:
            job.finished = True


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
