"""Staff-only website request lifecycle and booking confirmation."""

from datetime import UTC, datetime
from datetime import date as Date
from datetime import time as Time
from typing import Annotated, Literal, cast
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from app.access import Employee
from app.booking import (
    BookingEntry,
    BookingFields,
    ConflictDetail,
    insert_booking,
    normalize_fields,
    serialize,
    venue_in,
)
from app.booking_models import Reservation, VenueRecord, WebsiteBookingRequest, WebsiteRequestAudit
from app.db import Staff, engine
from app.website_requests import (
    ACTIVE_REQUESTS,
    WEBSITE_REMINDER_KIND,
    cancel_website_jobs,
    queue_website_job,
    request_status,
    reschedule_website_jobs,
    utc_start,
    validate_website_slot,
)

router = APIRouter(prefix="/api/v1/venues/{venue_id}/website-requests")
RequestStatus = Literal["new", "unreachable", "confirmed", "rejected", "expired"]
RejectionReason = Literal["no_capacity", "guest_declined", "could_not_reach", "duplicate", "other"]


class WebsiteRequestSummary(BaseModel):
    id: UUID
    venue_id: str
    date: Date
    time: Time
    count: int
    name: str
    status: RequestStatus
    version: int
    created_at: datetime
    updated_at: datetime


class WebsiteRequestEvent(BaseModel):
    action: str
    actor_name: str | None
    occurred_at: datetime
    reason: RejectionReason | None = None
    comment: str = ""
    before: dict[str, object] = Field(default_factory=dict)
    after: dict[str, object] = Field(default_factory=dict)


class WebsiteRequestDetail(WebsiteRequestSummary):
    phone: str
    comment: str
    reservation_id: UUID | None
    history: list[WebsiteRequestEvent]
    requires_new_time: bool


class WebsiteRequestPage(BaseModel):
    entries: list[WebsiteRequestSummary]
    active_count: int
    has_more: bool


class RequestVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1)


class RequestEdit(RequestVersion):
    action: Literal["edit"]
    fields: BookingFields


class RequestUnreachable(RequestVersion):
    action: Literal["unreachable"]


class RequestReject(RequestVersion):
    action: Literal["reject"]
    reason: RejectionReason
    comment: str = Field(default="", max_length=1000)


class RequestRestore(RequestVersion):
    action: Literal["restore"]
    date: Date | None = None
    time: Time | None = None
    agreed: bool = False


RequestChange = Annotated[RequestEdit | RequestUnreachable | RequestReject | RequestRestore,
                          Field(discriminator="action")]


def summarize(venue: VenueRecord, row: WebsiteBookingRequest, now: datetime) -> WebsiteRequestSummary:
    starts_at = row.starts_at.astimezone(ZoneInfo(venue.timezone))
    status = cast(RequestStatus, request_status(row, now))
    return WebsiteRequestSummary(
        id=row.id, venue_id=row.venue_id, date=starts_at.date(), time=starts_at.time(), count=row.count,
        name=row.name, status=status, version=row.version, created_at=row.created_at,
        updated_at=row.starts_at if status == "expired" else row.updated_at,
    )


def snapshot(venue: VenueRecord, row: WebsiteBookingRequest, now: datetime) -> dict[str, object]:
    return summarize(venue, row, now).model_dump(mode="json") | {"phone": row.phone, "comment": row.comment}


def detail(session: Session, venue: VenueRecord, row: WebsiteBookingRequest, now: datetime) -> WebsiteRequestDetail:
    summary = summarize(venue, row, now)
    history = [
        WebsiteRequestEvent(
            action=event.action, actor_name=name, occurred_at=event.occurred_at,
            reason=cast(RejectionReason | None, event.reason), comment=event.comment,
            before=event.before, after=event.after,
        )
        for event, name in session.execute(
            select(WebsiteRequestAudit, func.coalesce(Staff.display_name, Staff.username))
            .outerjoin(Staff, Staff.telegram_id == WebsiteRequestAudit.actor)
            .where(WebsiteRequestAudit.request_id == row.id).order_by(WebsiteRequestAudit.id.desc())
        )
    ]
    if summary.status == "expired":
        history.insert(0, WebsiteRequestEvent(
            action="expired", occurred_at=row.starts_at, actor_name=None,
        ))
    history.append(WebsiteRequestEvent(
        action="received", occurred_at=row.created_at, actor_name=None, after=row.original,
    ))
    linked = session.get(Reservation, row.reservation_id) if row.reservation_id else None
    return WebsiteRequestDetail(
        **summary.model_dump(), phone=row.phone, comment=row.comment,
        history=history, requires_new_time=row.starts_at <= now,
        reservation_id=linked.id if linked and not linked.deleted and linked.venue_id == venue.id else None,
    )


def find_request(session: Session, venue: VenueRecord, request_id: UUID, *, lock: bool = False) -> WebsiteBookingRequest:
    query = select(WebsiteBookingRequest).where(
        WebsiteBookingRequest.venue_id == venue.id, WebsiteBookingRequest.id == request_id,
    )
    row = session.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise HTTPException(404, "Заявка не найдена")
    return row


def verify_version(row: WebsiteBookingRequest, expected: int) -> None:
    if row.version != expected:
        raise HTTPException(
            409, "Заявка уже изменена", headers={"X-Booking-Error": "website_request_version_conflict"},
        )


def audit(
    session: Session, venue: VenueRecord, row: WebsiteBookingRequest,
    actor: int | None, action: str, now: datetime, before: dict[str, object],
    *, reason: str | None = None, comment: str = "",
) -> None:
    session.add(WebsiteRequestAudit(
        request_id=row.id, actor=actor, action=action, occurred_at=now,
        before=before, after=snapshot(venue, row, now), reason=reason, comment=comment,
    ))


@router.get("")
def website_request_queue(
    venue_id: str, actor: Employee, response: Response,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=10_000)] = 0,
    group: Literal["active", "history"] = "active", status: RequestStatus | None = None,
) -> WebsiteRequestPage:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        now = datetime.now(UTC)
        row = WebsiteBookingRequest
        expired = row.status.in_(ACTIVE_REQUESTS) & (row.starts_at <= now)
        effective = case((expired, "expired"), else_=row.status)
        active = effective.in_(ACTIVE_REQUESTS)
        by_venue = row.venue_id == venue.id
        active_count = session.scalar(select(func.count()).select_from(row).where(by_venue, active)) or 0
        query = select(row).where(by_venue, active if group == "active" else ~active)
        if status is not None:
            query = query.where(effective == status)
        last_change = case((expired | (row.status == "expired"), row.starts_at), else_=row.updated_at)
        ordering = (row.starts_at, row.id) if group == "active" else (last_change.desc(), row.id)
        entries = list(session.scalars(query.order_by(*ordering).offset(offset).limit(limit + 1)))
        return WebsiteRequestPage(
            entries=[summarize(venue, entry, now) for entry in entries[:limit]],
            active_count=active_count, has_more=len(entries) > limit,
        )


@router.get("/{request_id}")
def website_request_detail(
    venue_id: str, request_id: UUID, actor: Employee, response: Response,
) -> WebsiteRequestDetail:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        return detail(session, venue, find_request(session, venue, request_id), datetime.now(UTC))


@router.patch("/{request_id}", responses={409: {"model": ConflictDetail}})
def change_website_request(
    venue_id: str, request_id: UUID, data: RequestChange, actor: Employee, response: Response,
) -> WebsiteRequestDetail:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        row = find_request(session, venue, request_id, lock=True)
        now = datetime.now(UTC)
        verify_version(row, data.version)
        status = request_status(row, now)
        before = snapshot(venue, row, now)
        reason = None
        comment = ""
        if isinstance(data, RequestRestore):
            if status not in ("expired", "rejected"):
                raise HTTPException(409, "Заявка недоступна для восстановления")
            if status == "expired" or row.starts_at <= now or data.date is not None or data.time is not None:
                if not data.agreed or data.date is None or data.time is None:
                    raise HTTPException(422, "Согласуйте новую дату и время с гостем")
                fields = normalize_fields(BookingFields(
                    date=data.date, time=data.time, name=row.name, phone=row.phone, count=row.count, comment=row.comment,
                ))
                starts_at = utc_start(venue, fields)
                validate_website_slot(session, venue, fields, starts_at, now)
                if status == "expired":
                    audit(session, venue, row, None, "expired", row.starts_at, {})
                row.starts_at = starts_at
            else:
                current = summarize(venue, row, now)
                validate_website_slot(session, venue, BookingFields(
                    date=current.date, time=current.time, name=row.name, phone=row.phone, count=row.count,
                    comment=row.comment,
                ), row.starts_at, now)
            cancel_website_jobs(session, row.id)
            row.status = "new"
            row.cycle += 1
            row.cycle_at = now
            queue_website_job(session, venue, row, WEBSITE_REMINDER_KIND)
        elif status not in ACTIVE_REQUESTS:
            raise HTTPException(409, "Заявка уже обработана или просрочена")
        elif isinstance(data, RequestEdit):
            fields = normalize_fields(data.fields)
            starts_at = utc_start(venue, fields)
            validate_website_slot(session, venue, fields, starts_at, now)
            if (starts_at, fields.name, fields.phone, fields.count, fields.comment) == (
                row.starts_at, row.name, row.phone, row.count, row.comment,
            ):
                return detail(session, venue, row, now)
            row.starts_at, row.name, row.phone = starts_at, fields.name, fields.phone
            row.count, row.comment = fields.count, fields.comment
            reschedule_website_jobs(session, venue)
        elif isinstance(data, RequestUnreachable):
            if status != "new":
                raise HTTPException(409, "Статус заявки уже изменён")
            row.status = "unreachable"
        else:
            reason, comment = data.reason, data.comment.strip()
            if reason == "other" and not comment:
                raise HTTPException(422, "Укажите комментарий для другой причины.")
            row.status = "rejected"
            cancel_website_jobs(session, row.id)
        row.version += 1
        row.updated_at = now
        audit(session, venue, row, actor, data.action, now, before, reason=reason, comment=comment)
        session.flush()
        return detail(session, venue, row, now)


@router.post("/{request_id}/confirm", responses={409: {"model": ConflictDetail}})
def confirm_website_request(
    venue_id: str, request_id: UUID, data: RequestVersion, actor: Employee, response: Response,
) -> BookingEntry:
    response.headers["Cache-Control"] = "no-store"
    with Session(engine) as session, session.begin():
        # Keep the same lock order as booking, schedule and worker operations.
        venue = venue_in(session, venue_id, lock=True)
        row = find_request(session, venue, request_id, lock=True)
        if row.reservation_id is not None:
            if data.version not in (row.version - 1, row.version):
                verify_version(row, data.version)
            booking = session.get(Reservation, row.reservation_id)
            if booking is None or booking.venue_id != venue.id or booking.deleted:
                raise HTTPException(409, "Бронь по этой заявке недоступна")
            return serialize(venue, booking)

        now = datetime.now(UTC)
        verify_version(row, data.version)
        if request_status(row, now) not in ACTIVE_REQUESTS:
            raise HTTPException(409, "Заявка уже обработана или просрочена")
        current = summarize(venue, row, now)
        fields = BookingFields(
            date=current.date, time=current.time, name=row.name,
            phone=row.phone, count=row.count, comment=row.comment,
        )
        validate_website_slot(session, venue, fields, row.starts_at, now)
        before = snapshot(venue, row, now)
        entry = insert_booking(session, venue, uuid4(), fields, actor, status="confirmed")
        row.reservation_id = entry.id
        row.status = "confirmed"
        row.version += 1
        row.updated_at = now
        cancel_website_jobs(session, row.id)
        audit(session, venue, row, actor, "confirmed", now, before)
        return entry
