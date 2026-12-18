"""Internal intake service; deliberately not mounted on the public API."""

from datetime import UTC, datetime
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import DateTime, ForeignKey, Index, String, Text, UniqueConstraint, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.booking import BookingFields, normalize_fields, slots, venue_in
from app.booking_models import BookingClosure
from app.db import Base


class WebsiteBookingRequest(Base):
    __tablename__ = "website_booking_requests"
    __table_args__ = (
        Index("ix_website_requests_venue_created_at", "venue_id", "created_at"),
        UniqueConstraint("reservation_id", name="uq_website_requests_reservation_id"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True)
    venue_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    name: Mapped[str] = mapped_column(String(160))
    phone: Mapped[str] = mapped_column(String(12))
    count: Mapped[int]
    comment: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    reservation_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("reservations.id", name="fk_website_requests_reservation_id"),
    )


def create_website_booking_request(
    session: Session, venue_id: str, request_id: UUID, data: BookingFields,
) -> UUID:
    """Save only an application. The caller owns the transaction.

    The caller must resolve venue_id from trusted per-site configuration.
    A retry may reuse a request ID only for the same normalized application.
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
        return created

    # Under PostgreSQL READ COMMITTED this separate statement sees the winner.
    existing = session.get(WebsiteBookingRequest, request_id)
    if existing is None:
        raise HTTPException(409, "Не удалось повторно отправить заявку")
    return matching_receipt(existing)
