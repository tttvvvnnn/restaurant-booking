"""Internal intake service; deliberately not mounted on the public API."""

from datetime import UTC, datetime
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.booking import BookingFields, normalize_fields, slots, venue_in
from app.booking_models import BookingClosure, NotificationJob, WebsiteBookingRequest

WEBSITE_REQUEST_EVENT_KIND = "website_request"


def website_request_event_key(request_id: UUID) -> str:
    return f"{WEBSITE_REQUEST_EVENT_KIND}:{request_id}"


def create_website_booking_request(
    session: Session, venue_id: str, request_id: UUID, data: BookingFields,
    *, notify_staff: bool = False,
) -> UUID:
    """Save only an application. The caller owns the transaction.

    The caller must resolve venue_id from trusted per-site configuration.
    A retry may reuse a request ID only for the same normalized application.
    Only a newly inserted request queues an alert, and only on explicit opt-in.
    """
    # Match the lock order used when staff change venue hours or closures.
    venue = venue_in(session, venue_id, lock=True)
    fields = normalize_fields(data)
    local_start = datetime.combine(fields.date, fields.time, ZoneInfo(venue.timezone))
    try:
        starts_at = local_start.astimezone(UTC)
    except OverflowError as error:
        raise HTTPException(422, "Выберите доступное время заведения") from error
    now = datetime.now(UTC)
    values = {
        "id": request_id,
        "venue_id": venue.id,
        "starts_at": starts_at,
        "name": fields.name,
        "phone": fields.phone,
        "count": fields.count,
        "comment": fields.comment,
    }

    def matching_receipt(existing: WebsiteBookingRequest) -> UUID:
        if any(getattr(existing, field) != value for field, value in values.items()):
            raise HTTPException(409, "Не удалось повторно отправить заявку")
        return existing.id

    existing = session.get(WebsiteBookingRequest, request_id)
    if existing is not None:
        return matching_receipt(existing)

    if (
        local_start.utcoffset() != local_start.replace(fold=1).utcoffset()
        or starts_at <= now
        or fields.time.strftime("%H:%M") not in slots(venue, fields.date)
    ):
        raise HTTPException(422, "Выберите доступное время заведения")
    closed = session.scalar(select(BookingClosure.id).where(
        BookingClosure.venue_id == venue.id,
        BookingClosure.active.is_(True),
        BookingClosure.starts_at <= starts_at,
        BookingClosure.ends_at > starts_at,
    ).limit(1))
    if closed is not None:
        raise HTTPException(409, "Приём заявок на это время закрыт")

    created = session.scalar(insert(WebsiteBookingRequest).values(
        **values, created_at=now,
    ).on_conflict_do_nothing(
        index_elements=[WebsiteBookingRequest.id],
    ).returning(WebsiteBookingRequest.id))
    if created is not None:
        if notify_staff:
            session.add(NotificationJob(
                key=website_request_event_key(created), venue_id=venue.id,
                website_request_id=created, event_kind=WEBSITE_REQUEST_EVENT_KIND,
                due_at=now, planned_at=now, attempts=0, finished=False,
            ))
        return created

    # Under PostgreSQL READ COMMITTED this separate statement sees the winner.
    existing = session.get(WebsiteBookingRequest, request_id)
    if existing is None:
        raise HTTPException(409, "Не удалось повторно отправить заявку")
    return matching_receipt(existing)
