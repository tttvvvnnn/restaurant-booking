from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field, NaiveDatetime, StringConstraints
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import Administrator, Employee
from app.booking import (
    ACTIVE,
    ConflictDetail,
    HistoryEntry,
    closures_between,
    local_start,
    utc_boundary,
    venue_in,
)
from app.booking_models import (
    BookingClosure,
    ClosureAudit,
    NotificationJob,
    Reservation,
    VenueRecord,
)
from app.db import Staff, engine
from app.notification_messages import CLOSURE_FIELDS
from app.notification_settings import enabled

router = APIRouter(prefix="/api/v1/venues/{venue_id}/closures")
WARNING_WINDOW = timedelta(hours=1)
Month = Annotated[str, Query(pattern=r"^[0-9]{4}-[0-9]{2}$")]


class ClosureFields(BaseModel):
    starts_at: NaiveDatetime
    ends_at: NaiveDatetime
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
    comment: str = Field(default="", max_length=2000)
    all_day: bool = False


class ClosureEntry(ClosureFields):
    id: UUID
    version: int


class ConfirmClosure(ClosureFields):
    acknowledged: list[str] = Field(default_factory=list)


class ChangeClosure(ConfirmClosure):
    version: int = Field(ge=1)


class ClosureConflict(BaseModel):
    id: UUID
    version: int
    date: date
    time: time
    name: str
    count: int
    minutes_before: int | None


def interval(venue: VenueRecord, data: ClosureFields) -> tuple[datetime, datetime]:
    zone = ZoneInfo(venue.timezone)
    for boundary in (data.starts_at, data.ends_at):
        if boundary.second or boundary.microsecond or (data.all_day and boundary.time() != time()):
            raise HTTPException(422, "Проверьте время начала и окончания")
    start = data.starts_at.replace(tzinfo=zone).astimezone(UTC)
    end = data.ends_at.replace(tzinfo=zone).astimezone(UTC)
    if start >= end:
        raise HTTPException(422, "Окончание должно быть позже начала")
    return start, end


def serialize(venue: VenueRecord, item: BookingClosure) -> ClosureEntry:
    zone = ZoneInfo(venue.timezone)
    return ClosureEntry(
        id=item.id, version=item.version, title=item.title, comment=item.comment,
        all_day=item.all_day,
        starts_at=item.starts_at.astimezone(zone).replace(tzinfo=None),
        ends_at=item.ends_at.astimezone(zone).replace(tzinfo=None),
    )


def conflicts(session: Session, venue: VenueRecord, start: datetime,
              end: datetime) -> list[ClosureConflict]:
    bookings = session.scalars(select(Reservation).where(
        Reservation.venue_id == venue.id, Reservation.deleted.is_(False),
        Reservation.status.in_(ACTIVE), Reservation.starts_at >= start - WARNING_WINDOW,
        Reservation.starts_at < end,
    ).order_by(Reservation.starts_at, Reservation.id))
    result = []
    for booking in bookings:
        local = local_start(venue, booking)
        minutes = int((start - booking.starts_at).total_seconds() // 60)
        result.append(ClosureConflict(
            id=booking.id, version=booking.version, date=local.date(), time=local.time(),
            name=booking.name, count=booking.count, minutes_before=minutes if minutes > 0 else None,
        ))
    return result


def record_in(session: Session, venue_id: str, closure_id: UUID) -> BookingClosure:
    item = session.get(BookingClosure, closure_id)
    if item is None or item.venue_id != venue_id:
        raise HTTPException(404, "Закрытие не найдено")
    return item


def audit(session: Session, item: BookingClosure, actor: int, action: str,
          before: dict[str, object], after: dict[str, object]) -> None:
    session.add(ClosureAudit(
        closure_id=item.id, actor=actor, occurred_at=datetime.now(UTC),
        action=action, before=before, after=after,
    ))


def closure_event_key(closure_id: UUID, version: int) -> str:
    return f"closure:{closure_id}:{version}"


def queue_closure_event(session: Session, venue: VenueRecord, item: BookingClosure, kind: str) -> None:
    if venue.chat_id and enabled(venue.booking_notifications, kind):
        now = datetime.now(UTC)
        session.add(NotificationJob(
            key=closure_event_key(item.id, item.version), venue_id=venue.id, event_kind=kind,
            due_at=now, planned_at=now, attempts=0, finished=False,
        ))


def save(session: Session, venue: VenueRecord, item: BookingClosure, data: ConfirmClosure,
         actor: int, before: dict[str, object]) -> ClosureEntry:
    start, end = interval(venue, data)
    if any(other.id != item.id for other in closures_between(session, venue.id, start, end)):
        raise HTTPException(409, "В этот период уже есть закрытие бронирования")
    known = set(data.acknowledged)
    if any(f"{booking.id}:{booking.version}" not in known
           for booking in conflicts(session, venue, start, end)):
        raise HTTPException(409, "Проверьте актуальный список броней перед закрытием")
    item.starts_at, item.ends_at = start, end
    item.title, item.comment, item.all_day = data.title, data.comment.strip(), data.all_day
    if not before:
        session.add(item)
    session.flush()
    entry = serialize(venue, item)
    after = entry.model_dump(mode="json")
    audit(session, item, actor, "updated" if before else "created", before, after)
    if not before or any(before.get(field) != after[field] for field in CLOSURE_FIELDS):
        queue_closure_event(session, venue, item, "closure_changed" if before else "closure_created")
    return entry


@router.get("")
def list_closures(venue_id: str, month: Month, actor: Employee) -> list[ClosureEntry]:
    try:
        first = date.fromisoformat(month + "-01")
        following = (first + timedelta(days=32)).replace(day=1)
    except (ValueError, OverflowError) as error:
        raise HTTPException(422, "Неверный месяц") from error
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        items = closures_between(session, venue_id, utc_boundary(venue, first),
                                 utc_boundary(venue, following) + WARNING_WINDOW)
        return [serialize(venue, item) for item in items]


@router.post("/preview")
def preview(venue_id: str, data: ClosureFields, actor: Administrator) -> list[ClosureConflict]:
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        return conflicts(session, venue, *interval(venue, data))


@router.post("", status_code=201, responses={
    409: {"model": ConflictDetail, "description": "Overlapping closure or changed booking list"},
})
def create(venue_id: str, data: ConfirmClosure, actor: Administrator) -> ClosureEntry:
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        item = BookingClosure(id=uuid4(), venue_id=venue_id, version=1, active=True)
        return save(session, venue, item, data, actor, {})


@router.patch("/{closure_id}", responses={
    409: {"model": ConflictDetail, "description": "Stale version, overlapping closure or changed booking list"},
})
def change(venue_id: str, closure_id: UUID, data: ChangeClosure,
           actor: Administrator) -> ClosureEntry:
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        item = record_in(session, venue_id, closure_id)
        if not item.active or item.version != data.version:
            raise HTTPException(409, "Закрытие уже изменилось. Откройте его заново.")
        before = serialize(venue, item).model_dump(mode="json")
        item.version += 1
        return save(session, venue, item, data, actor, before)


@router.delete("/{closure_id}", status_code=204, responses={
    409: {"model": ConflictDetail, "description": "Closure version conflict"},
})
def reopen(venue_id: str, closure_id: UUID, version: int, actor: Administrator) -> None:
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        item = record_in(session, venue_id, closure_id)
        if not item.active or item.version != version:
            raise HTTPException(409, "Закрытие уже изменилось. Откройте его заново.")
        before = serialize(venue, item).model_dump(mode="json")
        item.active = False
        item.version += 1
        audit(session, item, actor, "reopened", before, {})
        queue_closure_event(session, venue, item, "closure_reopened")


@router.get("/{closure_id}/history")
def history(venue_id: str, closure_id: UUID, actor: Administrator) -> list[HistoryEntry]:
    with Session(engine) as session:
        record_in(session, venue_id, closure_id)
        events = session.execute(select(ClosureAudit, Staff)
                                 .join(Staff, Staff.telegram_id == ClosureAudit.actor)
                                 .where(ClosureAudit.closure_id == closure_id)
                                 .order_by(ClosureAudit.id.desc()))
        return [HistoryEntry(
            actor_name=staff.display_name, actor_username=staff.username,
            occurred_at=event.occurred_at,
            action=event.action, before=event.before, after=event.after,
        ) for event, staff in events]
