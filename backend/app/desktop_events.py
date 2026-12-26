"""Read-only projections over recorded events, with per-employee read receipts."""

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Request
from sqlalchemy import (
    BigInteger,
    DateTime,
    String,
    and_,
    case,
    cast,
    func,
    literal,
    or_,
    select,
    union_all,
)
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.booking import utc_boundary
from app.booking_models import (
    AuditEvent,
    BookingClosure,
    ClosureAudit,
    NotificationJob,
    Reservation,
    WebsiteBookingRequest,
    WebsiteRequestAudit,
)
from app.db import Base, Staff, engine
from app.desktop_insights import scope
from app.website_requests import ACTIVE_REQUESTS, WEBSITE_REMINDER_KIND, website_due

router = APIRouter(prefix="/api/v1/desktop", tags=["desktop-events"])


class DesktopRead(Base):
    __tablename__ = "desktop_event_reads"
    staff_id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    venue_id: Mapped[str] = mapped_column(String(24), primary_key=True)
    key: Mapped[str] = mapped_column(String(140), primary_key=True)
    read_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class SettingsAudit(Base):
    __tablename__ = "desktop_settings_audit"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    venue_id: Mapped[str] = mapped_column(String(24))
    actor: Mapped[int] = mapped_column(BigInteger)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    fields: Mapped[str] = mapped_column(String(200))


def historical(kind, model, entity_id, venue, action, actor, when, row_id, description):
    return select(
        (literal(kind + ":") + cast(row_id, String)).label("key"),
        literal(kind).label("kind"),
        cast(entity_id, String).label("object_id"),
        venue.label("venue"),
        action.label("action"),
        cast(actor, BigInteger).label("actor"),
        when.label("at"),
        description.label("description"),
    ).select_from(model)


def booking_events(*, link_hidden=True):
    return historical(
        "booking",
        AuditEvent,
        Reservation.id if link_hidden else case((~Reservation.deleted, Reservation.id)),
        Reservation.venue_id,
        case(
            (AuditEvent.action == "deleted", "deleted"),
            (
                (AuditEvent.after["status"].as_string() == "cancelled")
                & (AuditEvent.before["status"].as_string() != "cancelled"),
                "cancelled",
            ),
            else_=AuditEvent.action,
        ),
        AuditEvent.actor,
        AuditEvent.occurred_at,
        AuditEvent.id,
        literal(""),
    ).join(Reservation, Reservation.id == AuditEvent.reservation_id)


@router.get("/audit")
def audit(
    request: Request,
    venues: str,
    start: date | None = None,
    end: date | None = None,
    actor: int | None = None,
    action: str | None = None,
    page: int = Query(0, ge=0, le=10000),
):
    with Session(engine) as session:
        _, records, now = scope(session, request, venues, admin=True)
        branches = [
            booking_events(),
            historical(
                "request",
                WebsiteRequestAudit,
                WebsiteBookingRequest.id,
                WebsiteBookingRequest.venue_id,
                WebsiteRequestAudit.action,
                WebsiteRequestAudit.actor,
                WebsiteRequestAudit.occurred_at,
                WebsiteRequestAudit.id,
                literal(""),
            ).join(
                WebsiteBookingRequest, WebsiteBookingRequest.id == WebsiteRequestAudit.request_id
            ),
            historical(
                "closure",
                ClosureAudit,
                BookingClosure.id,
                BookingClosure.venue_id,
                ClosureAudit.action,
                ClosureAudit.actor,
                ClosureAudit.occurred_at,
                ClosureAudit.id,
                literal(""),
            ).join(BookingClosure, BookingClosure.id == ClosureAudit.closure_id),
            historical(
                "settings",
                SettingsAudit,
                SettingsAudit.id,
                SettingsAudit.venue_id,
                literal("settings"),
                SettingsAudit.actor,
                SettingsAudit.occurred_at,
                SettingsAudit.id,
                SettingsAudit.fields,
            ),
        ]
        if start and end and start > end:
            raise HTTPException(422, "Некорректный диапазон")
        if end and end == date.max:
            raise HTTPException(422, "Некорректная дата")
        feed = union_all(*branches).subquery()
        ranges = [
            and_(
                feed.c.venue == venue.id,
                feed.c.at
                >= max(
                    now - timedelta(days=180),
                    utc_boundary(venue, start) if start else now - timedelta(days=180),
                ),
                feed.c.at < (utc_boundary(venue, end + timedelta(days=1)) if end else now),
            )
            for venue in records
        ]
        base = select(feed).where(or_(*ranges))
        employees = session.execute(
            select(Staff.telegram_id, Staff.display_name)
            .where(Staff.telegram_id.in_(base.with_only_columns(feed.c.actor).distinct()))
            .order_by(Staff.display_name)
        )
        people = [{"id": str(id_), "name": name or "Сотрудник"} for id_, name in employees]
        actions = list(
            session.scalars(
                base.with_only_columns(feed.c.action).distinct().order_by(feed.c.action)
            )
        )
        if actor is not None:
            base = base.where(feed.c.actor == actor)
        if action:
            base = base.where(feed.c.action == action)
        rows = (
            session.execute(
                base.add_columns(Staff.display_name)
                .outerjoin(Staff, Staff.telegram_id == feed.c.actor)
                .order_by(feed.c.at.desc(), feed.c.key.desc())
                .offset(page * 25)
                .limit(26)
            )
            .mappings()
            .all()
        )
        entries = [
            dict(row, actor=str(row.actor) if row.actor is not None else None, result="success")
            for row in rows[:25]
        ]
        return {"entries": entries, "more": len(rows) > 25, "people": people, "actions": actions}


def notification_feed(session, venue, staff, now):
    since = now - timedelta(days=30)
    bookings = booking_events(link_hidden=False).where(
        Reservation.venue_id == venue.id, AuditEvent.occurred_at >= since
    )
    intake = historical(
        "intake",
        WebsiteBookingRequest,
        WebsiteBookingRequest.id,
        WebsiteBookingRequest.venue_id,
        literal("received"),
        literal(None),
        WebsiteBookingRequest.created_at,
        WebsiteBookingRequest.id,
        literal(""),
    ).where(WebsiteBookingRequest.venue_id == venue.id, WebsiteBookingRequest.created_at >= since)
    branches = [bookings, intake]
    if staff.role == "admin":
        branches.append(
            historical(
                "delivery",
                NotificationJob,
                func.coalesce(
                    cast(NotificationJob.website_request_id, String),
                    cast(NotificationJob.reservation_id, String),
                ),
                NotificationJob.venue_id,
                literal("delivery_failed"),
                literal(None),
                NotificationJob.due_at,
                NotificationJob.key,
                literal(""),
            ).where(
                NotificationJob.venue_id == venue.id,
                NotificationJob.last_error.is_not(None),
                NotificationJob.finished.is_(True),
                NotificationJob.due_at >= since,
            )
        )
    source = union_all(*branches).subquery()
    # Reminder keys are tied to the existing processing cycle. Reopening starts a new cycle.
    overdue = []
    pending = session.scalars(
        select(WebsiteBookingRequest).where(
            WebsiteBookingRequest.venue_id == venue.id,
            WebsiteBookingRequest.status.in_(ACTIVE_REQUESTS),
            WebsiteBookingRequest.starts_at > now,
        )
    )
    for row in pending:
        due = website_due(venue, row, WEBSITE_REMINDER_KIND)
        if due <= now:
            overdue.append(
                {
                    "key": f"waiting:{row.id}:{row.cycle}",
                    "kind": "intake",
                    "object_id": str(row.id),
                    "venue": venue.id,
                    "action": "overdue",
                    "at": due,
                }
            )
    return source, overdue


def notifications_data(session, venue, staff, now, unread_only):
    source, overdue = notification_feed(session, venue, staff, now)
    receipts = select(DesktopRead.key).where(
        DesktopRead.staff_id == staff.telegram_id, DesktopRead.venue_id == venue.id
    )
    unread = ~source.c.key.in_(receipts)
    filtered = select(
        source, (~unread).label("read"), func.count().filter(unread).over().label("unread_total")
    )
    if unread_only:
        filtered = filtered.where(unread)
    rows = [
        dict(row)
        for row in session.execute(
            filtered.order_by(source.c.at.desc(), source.c.key.desc()).limit(50)
        ).mappings()
    ]
    unread_total = rows[0]["unread_total"] if rows else 0
    for row in rows:
        del row["unread_total"]
    read = set(
        session.scalars(receipts.where(DesktopRead.key.in_([item["key"] for item in overdue])))
    )
    waiting_count = sum(item["key"] not in read for item in overdue)
    rows.extend(
        dict(item, read=item["key"] in read)
        for item in overdue
        if not unread_only or item["key"] not in read
    )
    rows.sort(key=lambda item: (item["at"], item["key"]), reverse=True)
    for row in rows[:50]:
        row["at"] = row["at"].astimezone(ZoneInfo(venue.timezone))
    return {
        "entries": rows[:50],
        "unread": unread_total + waiting_count,
    }


@router.get("/notifications")
def notifications(request: Request, venues: str, unread: bool = False):
    with Session(engine) as session:
        staff, (venue,), now = scope(session, request, venues, single=True)
        return notifications_data(session, venue, staff, now, unread)


@router.post("/notifications/read", status_code=204)
def mark_read(request: Request, venues: str, key: str | None = Query(None, max_length=140)):
    with Session(engine) as session, session.begin():
        staff, (venue,), now = scope(session, request, venues, single=True)
        source, overdue = notification_feed(session, venue, staff, now)
        values = select(literal(staff.telegram_id), literal(venue.id), source.c.key, literal(now))
        if key is not None:
            values = values.where(source.c.key == key)
        session.execute(
            insert(DesktopRead)
            .from_select(["staff_id", "venue_id", "key", "read_at"], values)
            .on_conflict_do_nothing()
        )
        rows = [
            {
                "staff_id": staff.telegram_id,
                "venue_id": venue.id,
                "key": item["key"],
                "read_at": now,
            }
            for item in overdue
            if key is None or item["key"] == key
        ]
        if rows:
            session.execute(insert(DesktopRead).values(rows).on_conflict_do_nothing())
