import asyncio
import logging
import os
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from html import escape
from typing import Literal
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from aiogram import Bot
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.enums import ParseMode
from aiogram.exceptions import (
    TelegramAPIError,
    TelegramBadRequest,
    TelegramForbiddenError,
    TelegramNetworkError,
    TelegramRetryAfter,
)
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup
from aiogram.utils.token import TokenValidationError
from pydantic import ValidationError
from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import SQLAlchemyError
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
    WebsiteBookingRequest,
)
from app.closures import ClosureEntry, closure_event_key
from app.db import engine
from app.notification_health import (
    FAILURE_THRESHOLD,
    event_log,
    progress,
    save_progress,
    start_worker,
)
from app.notification_messages import (
    BOOKING_FIELDS,
    CLOSURE_FIELDS,
    TITLES,
    TRANSITIONS,
    booking_changes,
    booking_message,
    closure_message,
    day_label,
    digest_messages,
    guests,
    plain,
    safe,
)
from app.notification_settings import enabled
from app.website_requests import (
    ACTIVE_REQUESTS,
    WEBSITE_KINDS,
    WEBSITE_REMINDER_KIND,
    request_status,
    website_due,
    website_reminder_key,
    website_request_event_key,
    working_due,
)

logger = logging.getLogger(__name__)
CLAIM_DURATION = timedelta(seconds=60)
DeliveryError = Literal["network", "timeout", "rate_limit", "forbidden", "bad_request", "telegram"]


@dataclass(frozen=True)
class Delivery:
    claim_id: UUID
    chat_id: int
    text: str
    markup: InlineKeyboardMarkup | None = None
    more: bool = False


def latest_edit(session: Session, booking: Reservation, *fields: str) -> AuditEvent | None:
    return session.scalar(select(AuditEvent).where(
        AuditEvent.reservation_id == booking.id, AuditEvent.action == "updated",
        or_(*(AuditEvent.before[field].as_string().is_distinct_from(AuditEvent.after[field].as_string())
              for field in fields)),
    ).order_by(AuditEvent.id.desc()).limit(1))


def event_entries(job: NotificationJob, booking: Reservation,
                  event: AuditEvent | None) -> tuple[BookingEntry, BookingEntry] | None:
    if event is None:
        return None
    try:
        before = BookingEntry.model_validate(event.before)
        after = BookingEntry.model_validate(event.after)
    except ValidationError:
        return None
    if before.id == after.id == booking.id and job.key == booking_event_key(booking.id, after.version):
        return before, after
    return None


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
                    due_at=due, planned_at=due, attempts=0, finished=False,
                ))


def candidates(now: datetime) -> list[tuple[str, str]]:
    with Session(engine) as session:
        rows = session.execute(
            select(NotificationJob.key, NotificationJob.venue_id)
            .join(VenueRecord, VenueRecord.id == NotificationJob.venue_id)
            .where(NotificationJob.finished.is_(False), NotificationJob.due_at <= now,
                   or_(NotificationJob.claim_until.is_(None), NotificationJob.claim_until <= now),
                   or_(NotificationJob.retry_until.is_(None), NotificationJob.retry_until <= now),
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

    changes: list[str] = []
    if job.includes_changes is not False and enabled(flags, "changed"):
        edit = event_entries(job, booking, latest_edit(session, booking, *BOOKING_FIELDS))
        if edit is not None and not booking_changes(edit[1], entry):
            changes = booking_changes(edit[0], edit[1])
    transition = None
    if kind != "changed":
        status = event_entries(job, booking, latest_edit(session, booking, "status"))
        if status is not None and status[1].status == entry.status:
            target = TRANSITIONS[entry.status]
            if kind in (target, "status_changed") and enabled(flags, target):
                transition = target
    if transition is not None:
        kind = transition
    elif changes and booking.status != "cancelled":
        kind = "changed"
    else:
        return None
    markup = reminder_markup(username, venue, booking, now) if kind in (
        "changed", "confirmed", "new_again",
    ) else None
    return booking_message(venue.name, entry, kind, changes=changes), markup


def current_closure_event(session: Session, venue: VenueRecord, job: NotificationJob,
                          *, include_overlap: bool = True) -> str | None:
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
    if kind == "closure_created" and include_overlap:
        overlaps = session.scalar(select(func.count()).select_from(Reservation).where(
            Reservation.venue_id == venue.id, Reservation.deleted.is_(False),
            Reservation.status.in_(ACTIVE), Reservation.starts_at >= closure.starts_at,
            Reservation.starts_at < closure.ends_at,
        )) or 0
    return closure_message(venue.name, snapshot, kind, before=before, overlaps=overlaps)


def current_reminder(session: Session, venue: VenueRecord, job: NotificationJob,
                     now: datetime) -> Reservation | None:
    booking = session.get(Reservation, job.reservation_id) if job.reservation_id else None
    if (booking is not None and booking.venue_id == venue.id and not booking.deleted
            and booking.status in REMIND and booking.schedule_version == job.schedule_version
            and booking.starts_at > now):
        return booking
    return None


def planned_delivery(session: Session, venue: VenueRecord, job: NotificationJob) -> datetime:
    if job.digest_date is not None:
        return datetime.combine(job.digest_date, venue.digest_at, ZoneInfo(venue.timezone))
    if job.planned_at is not None:
        return job.planned_at
    if job.event_kind is None and job.reservation_id:
        booking = session.get(Reservation, job.reservation_id)
        if booking is not None:
            return booking.starts_at - timedelta(minutes=venue.reminder_minutes)
    if job.event_kind:
        try:
            prefix, raw_id, raw_version = job.key.split(":")
            identity, version = UUID(raw_id), int(raw_version)
        except ValueError:
            return job.due_at
        if prefix == "closure":
            snapshot = ClosureAudit.before if job.event_kind == "closure_reopened" else ClosureAudit.after
            offset = int(job.event_kind == "closure_reopened")
            when = session.scalar(select(ClosureAudit.occurred_at).where(
                ClosureAudit.closure_id == identity, snapshot["version"].as_integer() == version - offset,
                ClosureAudit.action == {
                    "closure_reopened": "reopened", "closure_created": "created", "closure_changed": "updated",
                }.get(job.event_kind),
            ).order_by(ClosureAudit.id.desc()).limit(1))
        else:
            snapshot = AuditEvent.before if prefix == "delete" else AuditEvent.after
            when = session.scalar(select(AuditEvent.occurred_at).where(
                AuditEvent.reservation_id == identity, snapshot["version"].as_integer() == version,
                AuditEvent.action == ("deleted" if prefix == "delete" else "created" if version == 1 else "updated"),
            ).order_by(AuditEvent.id.desc()).limit(1))
        return when if when is not None else job.due_at
    return job.due_at


def current_website_request(
    session: Session, venue: VenueRecord, job: NotificationJob, now: datetime,
) -> WebsiteBookingRequest | None:
    if job.website_request_id is None or not enabled(venue.booking_notifications, job.event_kind or ""):
        return None
    row = session.get(WebsiteBookingRequest, job.website_request_id)
    if (
        row is None or row.venue_id != venue.id or row.reservation_id is not None
        or request_status(row, now) not in ACTIVE_REQUESTS
        or job.key != (website_reminder_key(row.id, row.cycle) if job.event_kind == WEBSITE_REMINDER_KIND
                       else website_request_event_key(row.id))
    ):
        return None
    return row


def website_request_event(
    session: Session, venue: VenueRecord, job: NotificationJob, now: datetime, username: str,
) -> tuple[str, InlineKeyboardMarkup] | None:
    row = current_website_request(session, venue, job, now)
    if row is None:
        return None
    local = row.starts_at.astimezone(ZoneInfo(venue.timezone))
    reminder = job.event_kind == WEBSITE_REMINDER_KIND
    title = "⏳ Заявка ожидает обработки" if reminder else "📩 Новая заявка с сайта"
    text = "\n".join((
        f"<b>{title}</b>", "", safe(venue.name), "",
        f"📅 {day_label(local.date())}", f"🕒 {local:%H:%M}", f"👥 {guests(row.count)}",
    ))
    if reminder:
        text += "\n\nЗаявка ожидает обработки более 15 минут."
    markup = InlineKeyboardMarkup(inline_keyboard=[[InlineKeyboardButton(
        text="Открыть заявку",
        url=f"https://t.me/{username}?startapp=request_{venue.id}_{row.id}",
    )]])
    return text, markup


def claim_delivery(username: str, key: str, venue_id: str) -> Delivery | None:
    now = datetime.now(UTC)
    with Session(engine) as session, session.begin():
        venue = session.get(VenueRecord, venue_id, with_for_update=True)
        if not venue or not venue.chat_id:
            return None
        job = session.get(NotificationJob, key, with_for_update=True)
        if (not job or job.venue_id != venue_id or job.finished or job.due_at > now or
            (job.retry_until is not None and job.retry_until > now) or
            (job.claim_until is not None and job.claim_until > now)):
            return None
        claim_id = uuid4()
        if job.event_kind is not None:
            event: tuple[str, InlineKeyboardMarkup | None] | None
            if job.event_kind in WEBSITE_KINDS:
                source = current_website_request(session, venue, job, now)
                if source is not None:
                    scheduled = website_due(venue, source, job.event_kind)
                    opening = working_due(venue, now, 0)
                    due = max(scheduled, opening or source.starts_at)
                    if due > now:
                        job.due_at = min(due, source.starts_at)
                        return None
                event = website_request_event(session, venue, job, now, username)
            elif job.event_kind.startswith("closure_"):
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
            booking = current_reminder(session, venue, job, now)
            if booking is None:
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
        if job.planned_at is None:
            job.planned_at = planned_delivery(session, venue, job)
        return delivery


def record_delivery(
    key: str, delivery: Delivery, *, message_id: int | None = None,
    retry_after: int = 0, category: DeliveryError | None = None, worker: UUID | None = None,
) -> bool:
    with Session(engine) as session, session.begin():
        job = session.get(NotificationJob, key, with_for_update=True)
        if not job or job.claim_id != delivery.claim_id:
            return False
        job.claim_id = None
        job.claim_until = None
        now = datetime.now(UTC)
        if worker is not None:
            progress(session, worker, now, state="processing", delivered=message_id is not None)
        previous_error = job.last_error
        planned = job.planned_at or job.due_at
        age_seconds = max(0, int((now - planned).total_seconds()))
        if message_id is None:
            job.attempts += 1
            job.last_error = category
            rejected = category in ("forbidden", "bad_request")
            delay = 900 if rejected else max(retry_after, min(300, 10 * job.attempts))
            job.due_at = max(job.due_at, now + timedelta(seconds=delay))
            job.retry_until = now + timedelta(seconds=retry_after) if category == "rate_limit" else None
            if previous_error != category or job.attempts in (1, FAILURE_THRESHOLD):
                event_log(logger, logging.WARNING if rejected or job.attempts >= FAILURE_THRESHOLD else logging.INFO,
                          "delivery_failure", venue=job.venue_id, category=category or "telegram",
                          attempts=job.attempts, age_seconds=age_seconds)
            return False

        if previous_error:
            event_log(logger, logging.INFO, "delivery_recovered", venue=job.venue_id,
                      category=previous_error, attempts=job.attempts, age_seconds=age_seconds)
        job.attempts = 0
        job.last_error = None
        job.retry_until = None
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


def error_category(error: TelegramAPIError | TimeoutError) -> DeliveryError:
    if isinstance(error, TelegramRetryAfter):
        return "rate_limit"
    if isinstance(error, TelegramForbiddenError):
        return "forbidden"
    if isinstance(error, TelegramBadRequest):
        return "bad_request"
    if isinstance(error, TimeoutError) or isinstance(error.__cause__, TimeoutError):
        return "timeout"
    if isinstance(error, TelegramNetworkError):
        return "timeout" if error.message == "Request timeout error" else "network"
    return "telegram"


async def process(bot: Bot, username: str, key: str, venue_id: str, worker: UUID | None = None) -> None:
    while True:
        delivery = await asyncio.to_thread(claim_delivery, username, key, venue_id)
        if delivery is None:
            return
        try:
            async with asyncio.timeout(15):
                message = await bot.send_message(
                    delivery.chat_id, delivery.text, parse_mode=ParseMode.HTML, reply_markup=delivery.markup,
                )
        except (TelegramAPIError, TimeoutError) as error:
            delay = error.retry_after if isinstance(error, TelegramRetryAfter) else 0
            await asyncio.to_thread(record_delivery, key, delivery, retry_after=delay,
                                    category=error_category(error), worker=worker)
            return
        else:
            more = await asyncio.to_thread(
                record_delivery, key, delivery, message_id=message.message_id, worker=worker,
            )
            if not more:
                return


async def run_cycle(bot: Bot, username: str, worker: UUID) -> None:
    now = datetime.now(UTC)
    await asyncio.to_thread(save_progress, worker, now, "processing")
    await asyncio.to_thread(schedule_digests, now)
    for key, venue_id in await asyncio.to_thread(candidates, now):
        await process(bot, username, key, venue_id, worker)
        await asyncio.to_thread(save_progress, worker, datetime.now(UTC), "processing")
    await asyncio.to_thread(save_progress, worker, datetime.now(UTC), "idle", cycled=True)


async def main() -> None:
    logging.basicConfig(level=logging.INFO)
    token = os.environ.get("BOT_TOKEN")
    if not token:
        event_log(logger, logging.INFO, "worker_not_configured")
        # Compose restarts exited services. Wait for a configuration change and replacement.
        await asyncio.Event().wait()
        return
    instance = uuid4()
    session = AiohttpSession(timeout=10)
    try:
        bot = Bot(token, session=session)
    except TokenValidationError:
        await session.close()
        try:
            now = datetime.now(UTC)
            await asyncio.to_thread(start_worker, instance, now)
            await asyncio.to_thread(save_progress, instance, now, "bad_token")
        except SQLAlchemyError:
            event_log(logger, logging.ERROR, "worker_error", category="postgres")
        event_log(logger, logging.ERROR, "worker_error", category="bad_token")
        await asyncio.Event().wait()
        return
    previous_error = None
    initialized = False
    username = None
    async with bot:
        while True:
            failure: str | None = None
            try:
                now = datetime.now(UTC)
                if not initialized:
                    await asyncio.to_thread(start_worker, instance, now)
                    initialized = True
                    event_log(logger, logging.INFO, "worker_started")
                if username is None:
                    await asyncio.to_thread(save_progress, instance, now, "starting")
                    async with asyncio.timeout(15):
                        username = (await bot.get_me()).username
                    if not username:
                        failure = "telegram"
                if username:
                    await run_cycle(bot, username, instance)
            except SQLAlchemyError:
                failure = "postgres"
            except (TelegramAPIError, TimeoutError) as error:
                failure = error_category(error)
            if failure and initialized:
                try:
                    await asyncio.to_thread(save_progress, instance, datetime.now(UTC),
                                            "postgres_error" if failure == "postgres" else "telegram_error")
                except SQLAlchemyError:
                    failure = "postgres"
            if failure != previous_error:
                if failure:
                    event_log(logger, logging.WARNING, "worker_error", category=failure)
                elif previous_error:
                    event_log(logger, logging.INFO, "worker_recovered", category=previous_error)
                previous_error = failure
            await asyncio.sleep(10)


if __name__ == "__main__":
    asyncio.run(main())
