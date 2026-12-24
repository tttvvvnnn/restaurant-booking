"""Internal website intake and scheduling shared by the staff API and worker."""

from datetime import UTC, datetime, time, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.booking import BookingFields, normalize_fields, slots, venue_in
from app.booking_models import BookingClosure, NotificationJob, VenueRecord, WebsiteBookingRequest
from app.notification_settings import enabled

WEBSITE_REQUEST_EVENT_KIND = "website_request"
WEBSITE_REMINDER_KIND = "website_reminder"
WEBSITE_KINDS = (WEBSITE_REQUEST_EVENT_KIND, WEBSITE_REMINDER_KIND)
ACTIVE_REQUESTS = ("new", "unreachable")


def request_status(row: WebsiteBookingRequest, now: datetime) -> str:
    if row.status in ACTIVE_REQUESTS and row.starts_at <= now:
        return "expired"
    return row.status


def website_request_event_key(request_id: UUID) -> str:
    return f"{WEBSITE_REQUEST_EVENT_KIND}:{request_id}"


def website_reminder_key(request_id: UUID, cycle: int) -> str:
    return f"{WEBSITE_REMINDER_KIND}:{request_id}:{cycle}"


def working_due(venue: VenueRecord, origin: datetime, minutes: int) -> datetime | None:
    """Consume only working time, treating overlapping overnight shifts as one interval."""
    zone = ZoneInfo(venue.timezone)
    first = origin.astimezone(zone).date() - timedelta(days=1)
    cursor = origin
    remaining = timedelta(minutes=minutes)
    # Fifteen one-minute shifts one week apart are sufficient even for the sparsest schedule.
    for offset in range(113):
        day = first + timedelta(days=offset)
        hours = venue.hours[day.weekday()]
        if hours is None:
            continue
        opening, closing = time.fromisoformat(hours["opens"]), time.fromisoformat(hours["closes"])
        start = datetime.combine(day, opening, zone).astimezone(UTC)
        end = datetime.combine(day + timedelta(days=int(closing <= opening)), closing, zone).astimezone(UTC)
        start = max(start, cursor)
        if start >= end:
            continue
        if remaining < end - start:
            return start + remaining
        remaining -= end - start
        cursor = end
    return None


def website_due(venue: VenueRecord, row: WebsiteBookingRequest, kind: str) -> datetime:
    origin = row.cycle_at if kind == WEBSITE_REMINDER_KIND else row.created_at
    return working_due(venue, origin, 15 if kind == WEBSITE_REMINDER_KIND else 0) or row.starts_at


def queue_website_job(
    session: Session, venue: VenueRecord, row: WebsiteBookingRequest, kind: str,
) -> None:
    if not enabled(venue.booking_notifications, kind):
        return
    key = (website_reminder_key(row.id, row.cycle) if kind == WEBSITE_REMINDER_KIND
           else website_request_event_key(row.id))
    due = website_due(venue, row, kind)
    session.execute(insert(NotificationJob).values(
        key=key, venue_id=venue.id, website_request_id=row.id, event_kind=kind,
        due_at=due, planned_at=due, attempts=0, finished=False,
    ).on_conflict_do_nothing(index_elements=[NotificationJob.key]))


def cancel_website_jobs(session: Session, request_id: UUID) -> None:
    session.execute(update(NotificationJob).where(
        NotificationJob.website_request_id == request_id, NotificationJob.finished.is_(False),
    ).values(finished=True, claim_id=None, claim_until=None))


def reschedule_website_jobs(session: Session, venue: VenueRecord) -> None:
    for job, row in session.execute(select(NotificationJob, WebsiteBookingRequest).join(
        WebsiteBookingRequest, NotificationJob.website_request_id == WebsiteBookingRequest.id,
    ).where(NotificationJob.venue_id == venue.id, NotificationJob.finished.is_(False))):
        if job.event_kind in WEBSITE_KINDS:
            due = website_due(venue, row, job.event_kind)
            job.due_at = job.planned_at = due


def utc_start(venue: VenueRecord, fields: BookingFields) -> datetime:
    local = datetime.combine(fields.date, fields.time, ZoneInfo(venue.timezone))
    try:
        return local.astimezone(UTC)
    except OverflowError as error:
        raise HTTPException(422, "Выберите доступное время заведения", headers={"X-Website-Intake-Error": "slot_unavailable"}) from error


def validate_website_slot(
    session: Session, venue: VenueRecord, fields: BookingFields, starts_at: datetime, now: datetime,
) -> None:
    local = datetime.combine(fields.date, fields.time, ZoneInfo(venue.timezone))
    if (local.utcoffset() != local.replace(fold=1).utcoffset() or starts_at <= now
            or fields.time.strftime("%H:%M") not in slots(venue, fields.date)):
        raise HTTPException(422, "Выберите доступное время заведения", headers={"X-Website-Intake-Error": "slot_unavailable"})
    closed = session.scalar(select(BookingClosure.id).where(
        BookingClosure.venue_id == venue.id, BookingClosure.active.is_(True),
        BookingClosure.starts_at <= starts_at, BookingClosure.ends_at > starts_at,
    ).limit(1))
    if closed is not None:
        raise HTTPException(409, "Приём заявок на это время закрыт", headers={"X-Website-Intake-Error": "slot_unavailable"})


def create_website_booking_request(
    session: Session, venue_id: str, request_id: UUID, data: BookingFields,
    *, notify_staff: bool = False, deduplicate_for: timedelta | None = None,
) -> UUID:
    """Accept an application only. Site routing must supply a trusted venue ID."""
    venue = venue_in(session, venue_id, lock=True)
    fields = normalize_fields(data)
    starts_at = utc_start(venue, fields)
    now = datetime.now(UTC)
    original = {
        "starts_at": starts_at.isoformat(), "name": fields.name, "phone": fields.phone,
        "count": fields.count, "comment": fields.comment,
    }

    def matching_receipt(existing: WebsiteBookingRequest) -> UUID:
        saved = dict(existing.original)
        timestamp = saved["starts_at"]
        if isinstance(timestamp, str):
            saved["starts_at"] = datetime.fromisoformat(timestamp).astimezone(UTC).isoformat()
        if existing.venue_id != venue.id or saved != original:
            raise HTTPException(409, "Не удалось повторно отправить заявку", headers={"X-Website-Intake-Error": "uuid_conflict"})
        return existing.id

    existing = session.get(WebsiteBookingRequest, request_id)
    if existing is not None:
        return matching_receipt(existing)

    if deduplicate_for is not None:
        # The venue row lock serializes submissions for this venue.
        recent = session.scalars(select(WebsiteBookingRequest).where(
            WebsiteBookingRequest.venue_id == venue.id,
            WebsiteBookingRequest.created_at >= now - deduplicate_for,
        ))
        for candidate in recent:
            # Staff can edit a request, so compare against the original submission.
            submitted = candidate.original
            timestamp = submitted.get("starts_at")
            if (
                submitted.get("phone") == fields.phone
                and isinstance(timestamp, str)
                and datetime.fromisoformat(timestamp) == starts_at
            ):
                if submitted != original:
                    raise HTTPException(409, "Заявка на это время уже получена с другими данными", headers={"X-Website-Intake-Error": "duplicate_changed"})
                raise HTTPException(409, "Заявка на это время уже получена", headers={"X-Website-Intake-Error": "duplicate"})
    validate_website_slot(session, venue, fields, starts_at, now)
    created = session.scalar(insert(WebsiteBookingRequest).values(
        id=request_id, venue_id=venue.id, starts_at=starts_at, name=fields.name, phone=fields.phone,
        count=fields.count, comment=fields.comment, created_at=now, updated_at=now,
        cycle_at=now, original=original,
    ).on_conflict_do_nothing(index_elements=[WebsiteBookingRequest.id]).returning(WebsiteBookingRequest))
    if created is not None:
        if notify_staff:
            for kind in WEBSITE_KINDS:
                queue_website_job(session, venue, created, kind)
        return created.id

    # Under PostgreSQL READ COMMITTED this separate statement sees the winner.
    existing = session.get(WebsiteBookingRequest, request_id)
    if existing is None:
        raise HTTPException(409, "Не удалось повторно отправить заявку", headers={"X-Website-Intake-Error": "uuid_conflict"})
    return matching_receipt(existing)
