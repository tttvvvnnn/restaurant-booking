import asyncio
import logging
import os
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from html import escape
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from aiogram import Bot
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.enums import ParseMode
from aiogram.exceptions import (
    TelegramAPIError,
    TelegramBadRequest,
    TelegramForbiddenError,
    TelegramRetryAfter,
)
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup
from pydantic import ValidationError
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.booking import (
    ACTIVE,
    REMIND,
    BookingEntry,
    booking_event_key,
    day_entries,
    serialize,
)
from app.booking_models import (
    AuditEvent,
    BookingClosure,
    ClosureAudit,
    NotificationJob,
    Reservation,
    VenueRecord,
)
from app.closures import ClosureEntry, closure_event_key
from app.db import engine
from app.notification_messages import (
    BOOKING_FIELDS,
    CLOSURE_FIELDS,
    TITLES,
    TRANSITIONS,
    booking_changes,
    booking_message,
    closure_message,
    digest_messages,
    plain,
)
from app.notification_settings import enabled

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
            if not venue or not venue.chat_id or not enabled(venue.booking_notifications, "digest"):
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
                   VenueRecord.chat_id.is_not(None),
                   or_(
                       NotificationJob.event_kind.is_not(None),
                       and_(NotificationJob.digest_date.is_not(None),
                            VenueRecord.booking_notifications["digest"].as_boolean().is_not(False)),
                       and_(NotificationJob.digest_date.is_(None),
                            VenueRecord.booking_notifications["reminder"].as_boolean().is_not(False)),
                   ))
            .order_by(NotificationJob.due_at).limit(30)
        )
        return [(key, venue_id) for key, venue_id in rows]


def digest_chunks(session: Session, venue: VenueRecord, today: date) -> list[str]:
    entries = [b for b in day_entries(session, venue, today) if b.status in ACTIVE]
    return digest_messages(venue.name, today, [serialize(venue, b) for b in entries])


def reminder_markup(
    username: str, venue: VenueRecord, booking: Reservation, now: datetime,
) -> InlineKeyboardMarkup:
    buttons = [InlineKeyboardButton(
        text="Открыть бронь", url=f"https://t.me/{username}?startapp={venue.id}_{booking.id}",
    )]
    if booking.status == "new" and not booking.deleted and booking.starts_at > now:
        buttons.append(InlineKeyboardButton(
            text="Подтвердить", callback_data=f"confirm:{booking.id}:{booking.schedule_version}",
        ))
    return InlineKeyboardMarkup(inline_keyboard=[buttons])


def current_booking_event(
    session: Session, venue: VenueRecord, job: NotificationJob, now: datetime, username: str,
) -> tuple[str, InlineKeyboardMarkup | None] | None:
    kind = job.event_kind
    if kind is None or (kind != "status_changed" and kind not in TITLES):
        return None
    booking = session.get(Reservation, job.reservation_id) if job.reservation_id else None
    if booking is None or booking.venue_id != venue.id or booking.deleted != (kind == "deleted"):
        return None
    flags = venue.booking_notifications
    entry = serialize(venue, booking)
    if kind == "deleted":
        if not enabled(flags, kind) or job.key != booking_event_key(booking.id, booking.version, deleted=True):
            return None
        deletion = session.scalar(select(AuditEvent).where(
            AuditEvent.reservation_id == booking.id, AuditEvent.action == "deleted",
            AuditEvent.before["version"].as_integer() == booking.version,
            AuditEvent.after["deleted"].as_boolean().is_(True),
        ).order_by(AuditEvent.id.desc()).limit(1))
        if deletion is None:
            return None
        try:
            snapshot = BookingEntry.model_validate(deletion.before)
        except ValidationError:
            return None
        if snapshot.id != booking.id:
            return None
        return booking_message(venue.name, snapshot, kind), None
    if kind == "created":
        if (not enabled(flags, kind) or job.key != booking_event_key(booking.id, 1)
                or booking.status not in REMIND or booking.starts_at <= now):
            return None
        return booking_message(venue.name, entry, kind), reminder_markup(username, venue, booking, now)

    fields = (*BOOKING_FIELDS, "status") if kind == "changed" else ("status",)
    event = session.scalar(select(AuditEvent).where(
        AuditEvent.reservation_id == booking.id, AuditEvent.action == "updated",
        or_(*(AuditEvent.before[field].as_string().is_distinct_from(AuditEvent.after[field].as_string())
              for field in fields)),
    ).order_by(AuditEvent.id.desc()).limit(1))
    if event is None:
        return None
    try:
        before = BookingEntry.model_validate(event.before)
        after = BookingEntry.model_validate(event.after)
    except ValidationError:
        return None
    if (before.id != booking.id or after.id != booking.id or after.status != booking.status
            or job.key != booking_event_key(booking.id, after.version)):
        return None
    transition = TRANSITIONS[after.status] if before.status != after.status else None
    if kind == "status_changed":
        if transition is None:
            return None
        kind = transition
    if not enabled(flags, kind) or (kind != "changed" and transition != kind):
        return None
    changes = booking_changes(before, after) if enabled(flags, "changed") and not booking_changes(after, entry) else []
    if kind == "changed" and not changes:
        return None
    markup = reminder_markup(username, venue, booking, now) if kind in (
        "changed", "confirmed", "new_again",
    ) else None
    return booking_message(venue.name, entry, kind, changes=changes), markup


def current_closure_event(session: Session, venue: VenueRecord, job: NotificationJob) -> str | None:
    kind = job.event_kind
    if kind not in ("closure_created", "closure_changed", "closure_reopened") or not enabled(
        venue.booking_notifications, kind,
    ):
        return None
    try:
        prefix, raw_id, _ = job.key.split(":")
        closure_id = UUID(raw_id)
    except ValueError:
        return None
    closure = session.get(BookingClosure, closure_id)
    if (prefix != "closure" or closure is None or closure.venue_id != venue.id
            or closure.active != (kind != "closure_reopened")):
        return None
    event = session.scalar(select(ClosureAudit).where(
        ClosureAudit.closure_id == closure.id,
        or_(ClosureAudit.action != "updated",
            *(ClosureAudit.before[field].as_string().is_distinct_from(
                ClosureAudit.after[field].as_string()) for field in CLOSURE_FIELDS)),
    ).order_by(ClosureAudit.id.desc()).limit(1))
    if event is None or event.action != {
        "closure_created": "created", "closure_changed": "updated", "closure_reopened": "reopened",
    }[kind]:
        return None
    try:
        snapshot = ClosureEntry.model_validate(event.before if not closure.active else event.after)
        before = ClosureEntry.model_validate(event.before) if kind == "closure_changed" else None
    except ValidationError:
        return None
    version = snapshot.version if closure.active else snapshot.version + 1
    if snapshot.id != closure.id or job.key != closure_event_key(closure.id, version):
        return None
    overlaps = 0
    if kind == "closure_created":
        overlaps = session.scalar(select(func.count()).select_from(Reservation).where(
            Reservation.venue_id == venue.id, Reservation.deleted.is_(False),
            Reservation.status.in_(ACTIVE), Reservation.starts_at >= closure.starts_at,
            Reservation.starts_at < closure.ends_at,
        )) or 0
    return closure_message(venue.name, snapshot, kind, before=before, overlaps=overlaps)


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
            event: tuple[str, InlineKeyboardMarkup | None] | None
            if job.event_kind.startswith("closure_"):
                closure_text = current_closure_event(session, venue, job)
                event = (closure_text, None) if closure_text is not None else None
            else:
                event = current_booking_event(session, venue, job, now, username)
            if event is None:
                job.finished = True
                return None
            delivery = Delivery(claim_id, venue.chat_id, *event)
        elif job.digest_date is not None:
            if not enabled(venue.booking_notifications, "digest"):
                return None
            today = now.astimezone(ZoneInfo(venue.timezone)).date()
            if job.digest_date != today:
                job.finished = True
                job.digest_chunks = None
                job.digest_html_chunks = None
                return None
            due = datetime.combine(today, venue.digest_at, ZoneInfo(venue.timezone))
            if due > now:
                job.due_at = due
                return None
            if job.digest_chunks is None or job.digest_chat_id != venue.chat_id:
                job.digest_html_chunks = digest_chunks(session, venue, today)
                job.digest_chunks = [plain(chunk) for chunk in job.digest_html_chunks]
                job.digest_chat_id = venue.chat_id
                job.digest_offset = 0
            offset = job.digest_offset or 0
            chunks = job.digest_chunks
            html = job.digest_html_chunks
            if offset >= len(chunks):
                job.finished = True
                job.digest_chunks = None
                job.digest_html_chunks = None
                return None
            markup = InlineKeyboardMarkup(inline_keyboard=[[InlineKeyboardButton(
                text="Открыть бронирования",
                url=f"https://t.me/{username}?startapp={venue.id}_day_{job.digest_date}",
            )]])
            delivery = Delivery(
                claim_id, venue.chat_id,
                html[offset] if html and [plain(chunk) for chunk in html] == chunks
                else escape(chunks[offset], quote=False),
                markup, more=offset + 1 < len(chunks),
            )
        else:
            if not enabled(venue.booking_notifications, "reminder"):
                return None
            booking = session.get(Reservation, job.reservation_id) if job.reservation_id else None
            if (booking is None or booking.venue_id != venue.id or booking.deleted or booking.status not in REMIND or
                booking.schedule_version != job.schedule_version or booking.starts_at <= now):
                job.finished = True
                return None
            delivery = Delivery(
                claim_id, venue.chat_id,
                booking_message(venue.name, serialize(venue, booking), "reminder",
                                today=now.astimezone(ZoneInfo(venue.timezone)).date()),
                reminder_markup(username, venue, booking, now),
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
            job.digest_html_chunks = None
        return delivery.more


async def process(bot: Bot, username: str, key: str, venue_id: str) -> None:
    while True:
        delivery = await asyncio.to_thread(claim_delivery, username, key, venue_id)
        if delivery is None:
            return
        try:
            message = await bot.send_message(
                delivery.chat_id, delivery.text, parse_mode=ParseMode.HTML, reply_markup=delivery.markup,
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
