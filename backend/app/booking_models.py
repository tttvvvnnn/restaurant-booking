from datetime import date, datetime, time
from uuid import UUID

from sqlalchemy import (
    JSON,
    BigInteger,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class VenueRecord(Base):
    __tablename__ = "venues"

    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    timezone: Mapped[str] = mapped_column(String(64))
    hours: Mapped[list[dict[str, str] | None]] = mapped_column(JSON)
    step: Mapped[int]
    chat_id: Mapped[int | None] = mapped_column(BigInteger)
    digest_at: Mapped[time]
    reminder_minutes: Mapped[int]
    settings_version: Mapped[int] = mapped_column(server_default=text("1"))
    booking_notifications: Mapped[dict[str, bool]] = mapped_column(
        JSON, server_default=text("'{}'"),
    )


class Reservation(Base):
    __tablename__ = "reservations"

    id: Mapped[UUID] = mapped_column(primary_key=True)
    venue_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    name: Mapped[str] = mapped_column(String(160))
    phone: Mapped[str] = mapped_column(String(12))
    count: Mapped[int]
    comment: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(16))
    created_by: Mapped[int] = mapped_column(BigInteger, ForeignKey("staff.telegram_id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    version: Mapped[int]
    schedule_version: Mapped[int]
    deleted: Mapped[bool]


class AuditEvent(Base):
    __tablename__ = "audit_events"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    reservation_id: Mapped[UUID] = mapped_column(ForeignKey("reservations.id"))
    actor: Mapped[int] = mapped_column(BigInteger, ForeignKey("staff.telegram_id"))
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    action: Mapped[str] = mapped_column(String(12))
    before: Mapped[dict[str, object]] = mapped_column(JSON)
    after: Mapped[dict[str, object]] = mapped_column(JSON)


class GuestProfile(Base):
    __tablename__ = "guests"

    venue_id: Mapped[str] = mapped_column(ForeignKey("venues.id"), primary_key=True)
    phone: Mapped[str] = mapped_column(String(12), primary_key=True)
    name: Mapped[str] = mapped_column(String(160))


class BookingClosure(Base):
    __tablename__ = "booking_closures"

    id: Mapped[UUID] = mapped_column(primary_key=True)
    venue_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    ends_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    title: Mapped[str] = mapped_column(String(160))
    comment: Mapped[str] = mapped_column(Text)
    all_day: Mapped[bool]
    version: Mapped[int]
    active: Mapped[bool]


class ClosureAudit(Base):
    __tablename__ = "closure_audit"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    closure_id: Mapped[UUID] = mapped_column(ForeignKey("booking_closures.id"))
    actor: Mapped[int] = mapped_column(ForeignKey("staff.telegram_id"))
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    action: Mapped[str] = mapped_column(String(12))
    before: Mapped[dict[str, object]] = mapped_column(JSON)
    after: Mapped[dict[str, object]] = mapped_column(JSON)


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
    status: Mapped[str] = mapped_column(String(16), server_default="new")
    version: Mapped[int] = mapped_column(server_default="1")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    cycle_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    cycle: Mapped[int] = mapped_column(server_default="1")
    original: Mapped[dict[str, object]] = mapped_column(JSON)
    reservation_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("reservations.id", name="fk_website_requests_reservation_id"),
    )


class WebsiteRequestAudit(Base):
    __tablename__ = "website_request_audit"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    request_id: Mapped[UUID] = mapped_column(ForeignKey("website_booking_requests.id", ondelete="CASCADE"))
    actor: Mapped[int | None] = mapped_column(ForeignKey("staff.telegram_id"))
    action: Mapped[str] = mapped_column(String(16))
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    before: Mapped[dict[str, object]] = mapped_column(JSON)
    after: Mapped[dict[str, object]] = mapped_column(JSON)
    reason: Mapped[str | None] = mapped_column(String(32))
    comment: Mapped[str] = mapped_column(Text)


class NotificationJob(Base):
    __tablename__ = "notification_jobs"

    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    venue_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    reservation_id: Mapped[UUID | None] = mapped_column(ForeignKey("reservations.id"))
    schedule_version: Mapped[int | None]
    website_request_id: Mapped[UUID | None] = mapped_column(ForeignKey(
        "website_booking_requests.id", name="fk_notification_jobs_website_request_id",
    ))
    digest_date: Mapped[date | None]
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    planned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    retry_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(String(24))
    attempts: Mapped[int]
    finished: Mapped[bool]
    claim_id: Mapped[UUID | None]
    claim_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    sent_messages: Mapped[list[dict[str, int]] | None] = mapped_column(JSON)
    digest_chunks: Mapped[list[str] | None] = mapped_column(JSON)
    digest_html_chunks: Mapped[list[str] | None] = mapped_column(JSON)
    digest_chat_id: Mapped[int | None] = mapped_column(BigInteger)
    digest_offset: Mapped[int | None]
    event_kind: Mapped[str | None] = mapped_column(String(16))
    includes_changes: Mapped[bool | None]
    # Compatibility snapshot for previous workers; current workers render from reservation and audit.
    event_text: Mapped[str | None] = mapped_column(Text)


class NotificationWorker(Base):
    __tablename__ = "notification_worker"

    name: Mapped[str] = mapped_column(String(24), primary_key=True)
    instance: Mapped[UUID]
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    cycle_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    progress_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    state: Mapped[str] = mapped_column(String(24))
