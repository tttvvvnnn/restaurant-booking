import re
from calendar import monthrange
from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.access import Employee
from app.booking_models import (
    AuditEvent,
    BookingClosure,
    GuestProfile,
    NotificationJob,
    Reservation,
    VenueRecord,
)
from app.db import Staff, engine

router = APIRouter(prefix="/api/v1/venues/{venue_id}")
Status = Literal["new", "confirmed", "arrived", "no_show", "cancelled"]
ACTIVE = ("new", "confirmed", "arrived")
REMIND = ("new", "confirmed")
STATUS_LABELS = {
    "new": "Новая", "confirmed": "Подтверждена", "arrived": "Гости пришли",
    "no_show": "Не пришли", "cancelled": "Отменена",
}
BOOKING_EVENT_TITLES = {
    "created": "Новая бронь", "cancelled": "Бронь отменена",
    "arrived": "Гости пришли", "status_changed": "Изменён статус брони",
}


class Contact(BaseModel):
    phone: str = Field(max_length=32)


class BookingFields(Contact):
    date: date
    time: time
    name: str = Field(min_length=1, max_length=160)
    count: int = Field(ge=1, le=999)
    comment: str = Field(default="", max_length=2000)


class NewBooking(BookingFields):
    id: UUID


class BookingChange(BaseModel):
    version: int = Field(ge=1)
    fields: BookingFields | None = None
    status: Status | None = None


class BookingEntry(BookingFields):
    id: UUID
    status: Status
    version: int


class ConflictDetail(BaseModel):
    detail: str


class CreationReplayDetail(BaseModel):
    message: str
    original: BookingEntry


class CreationReplayConflict(BaseModel):
    detail: CreationReplayDetail


class DayLoad(BaseModel):
    date: date
    reservations: int
    guests: int


class GuestHistory(BaseModel):
    name: str | None
    visits: int
    no_shows: list[BookingEntry]
    comments: list[BookingEntry]


class HistoryEntry(BaseModel):
    actor_name: str | None
    actor_username: str | None
    occurred_at: datetime
    action: str
    before: dict[str, object]
    after: dict[str, object]


def venue_in(session: Session, venue_id: str, *, lock: bool = False) -> VenueRecord:
    venue = session.get(VenueRecord, venue_id, with_for_update=lock)
    if venue is None:
        raise HTTPException(404, "Заведение не найдено")
    return venue


def booking_in(session: Session, venue_id: str, booking_id: UUID) -> Reservation:
    booking = session.get(Reservation, booking_id)
    if booking is None or booking.venue_id != venue_id or booking.deleted:
        raise HTTPException(404, "Бронь не найдена")
    return booking


def local_start(venue: VenueRecord, booking: Reservation) -> datetime:
    return booking.starts_at.astimezone(ZoneInfo(venue.timezone))


def serialize(venue: VenueRecord, booking: Reservation) -> BookingEntry:
    start = local_start(venue, booking)
    return BookingEntry.model_validate({
        "id": booking.id, "date": start.date(), "time": start.time(),
        "name": booking.name, "phone": booking.phone, "count": booking.count,
        "comment": booking.comment, "status": booking.status, "version": booking.version,
    })


def utc_boundary(venue: VenueRecord, day: date) -> datetime:
    return datetime.combine(day, time(), ZoneInfo(venue.timezone)).astimezone(UTC)


def closures_between(session: Session, venue_id: str, start: datetime,
                     end: datetime) -> list[BookingClosure]:
    return list(session.scalars(select(BookingClosure).where(
        BookingClosure.venue_id == venue_id, BookingClosure.active.is_(True),
        BookingClosure.starts_at < end, BookingClosure.ends_at > start,
    ).order_by(BookingClosure.starts_at)))


def day_entries(session: Session, venue: VenueRecord, day: date) -> list[Reservation]:
    return list(session.scalars(select(Reservation).where(
        Reservation.venue_id == venue.id,
        Reservation.deleted.is_(False),
        Reservation.starts_at >= utc_boundary(venue, day),
        Reservation.starts_at < utc_boundary(venue, day + timedelta(days=1)),
    ).order_by(Reservation.starts_at, Reservation.id)))


def phone_number(value: str) -> str:
    digits = re.sub(r"[^0-9]", "", value)
    if len(digits) == 10:
        digits = "7" + digits
    if len(digits) == 11 and digits.startswith("8"):
        digits = "7" + digits[1:]
    if not re.fullmatch(r"7[0-9]{10}", digits):
        raise HTTPException(422, "Введите номер в формате +7")
    return "+" + digits


def phone_entries(session: Session, venue: VenueRecord, phone: str) -> list[Reservation]:
    return list(session.scalars(select(Reservation).where(
        Reservation.venue_id == venue.id,
        Reservation.deleted.is_(False),
        Reservation.phone == phone_number(phone),
    ).order_by(Reservation.starts_at.desc(), Reservation.id)))


def slots(venue: VenueRecord, day: date) -> list[str]:
    available: set[str] = set()
    for offset in (0, 1):
        hours = venue.hours[(day.weekday() - offset) % 7]
        if hours is None:
            continue
        opens = time.fromisoformat(hours["opens"])
        closes = time.fromisoformat(hours["closes"])
        start = opens.hour * 60 + opens.minute
        end = closes.hour * 60 + closes.minute
        if end <= start:
            end += 1440
        for minute in range(start, end, venue.step):
            local = minute - offset * 1440
            if 0 <= local < 1440:
                available.add(f"{local // 60:02}:{local % 60:02}")
    return sorted(available)


def normalize_fields(data: BookingFields) -> BookingFields:
    name = data.name.strip()
    if not name:
        raise HTTPException(422, "Введите ФИО гостя")
    if data.time.tzinfo or data.time.second or data.time.microsecond:
        raise HTTPException(422, "Укажите местное время с точностью до минуты")
    return BookingFields(
        date=data.date, time=data.time, name=name, phone=phone_number(data.phone),
        count=data.count, comment=data.comment.strip(),
    )


def apply_fields(
    session: Session, venue: VenueRecord, booking: Reservation, data: BookingFields,
) -> None:
    data = normalize_fields(data)
    start = datetime.combine(data.date, data.time, ZoneInfo(venue.timezone)).astimezone(UTC)
    previous = getattr(booking, "starts_at", None)
    if start != previous and data.time.strftime("%H:%M") not in slots(venue, data.date):
        raise HTTPException(422, "Выберите время в пределах графика заведения")
    if start != previous and session.scalar(select(BookingClosure.id).where(
        BookingClosure.venue_id == venue.id, BookingClosure.active.is_(True),
        BookingClosure.starts_at <= start, BookingClosure.ends_at > start,
    ).limit(1)) is not None:
        raise HTTPException(409, "Бронирование закрыто на это время. Выберите другое время.")
    booking.starts_at = start
    booking.name = data.name
    booking.phone = data.phone
    booking.count = data.count
    booking.comment = data.comment


def audit(
    session: Session, actor: int, booking: Reservation, action: str,
    before: dict[str, object], after: dict[str, object],
) -> None:
    session.add(AuditEvent(
        actor=actor, reservation_id=booking.id, action=action,
        occurred_at=datetime.now(UTC), before=before, after=after,
    ))


def queue_reminder(session: Session, venue: VenueRecord, booking: Reservation) -> None:
    if booking.deleted or booking.status not in REMIND or booking.starts_at <= datetime.now(UTC):
        return
    key = f"booking:{booking.id}:{booking.schedule_version}"
    if session.get(NotificationJob, key) is None:
        session.add(NotificationJob(
            key=key, venue_id=venue.id, reservation_id=booking.id,
            schedule_version=booking.schedule_version,
            due_at=booking.starts_at - timedelta(minutes=venue.reminder_minutes),
            attempts=0, finished=False,
        ))


def queue_booking_event(
    session: Session, venue: VenueRecord, entry: BookingEntry, previous_status: Status | None,
) -> None:
    if previous_status is None:
        kind = "created"
    elif previous_status == entry.status:
        return
    elif entry.status == "cancelled":
        kind = "cancelled"
    elif entry.status == "arrived":
        kind = "arrived"
    else:
        kind = "status_changed"
    if not venue.chat_id or not venue.booking_notifications.get(kind, False):
        return
    session.add(NotificationJob(
        key=booking_event_key(entry.id, entry.version), venue_id=venue.id, reservation_id=entry.id,
        due_at=datetime.now(UTC), attempts=0, finished=False, event_kind=kind,
        # Older workers can still deliver jobs written during a rolling update or rollback.
        event_text=booking_event_text(venue, entry, kind, previous_status),
    ))


def booking_event_key(booking_id: UUID, version: int) -> str:
    return f"event:{booking_id}:{version}"


def booking_event_text(
    venue: VenueRecord, entry: BookingEntry, kind: str, previous_status: str | None,
) -> str:
    title = BOOKING_EVENT_TITLES[kind]
    message = (
        f"{title} · {venue.name}\n{entry.date:%d.%m.%Y} · {entry.time:%H:%M}\n"
        f"{entry.name} · гостей: {entry.count}"
    )
    if previous_status is not None:
        message += f"\n{STATUS_LABELS[previous_status]} → {STATUS_LABELS[entry.status]}"
    return message


@router.get("/calendar")
def calendar(venue_id: str, month: Annotated[str, Query(pattern=r"^[0-9]{4}-[0-9]{2}$")],
             actor: Employee) -> list[DayLoad]:
    try:
        start = date.fromisoformat(month + "-01")
        end = start + timedelta(days=monthrange(start.year, start.month)[1])
    except (ValueError, OverflowError) as error:
        raise HTTPException(422, "Укажите месяц в формате ГГГГ-ММ") from error
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        entries = session.scalars(select(Reservation).where(
            Reservation.venue_id == venue.id, Reservation.deleted.is_(False),
            Reservation.status.in_(ACTIVE),
            Reservation.starts_at >= utc_boundary(venue, start),
            Reservation.starts_at < utc_boundary(venue, end),
        ))
        result: dict[date, DayLoad] = {}
        for entry in entries:
            day = local_start(venue, entry).date()
            tally = result.setdefault(day, DayLoad(date=day, reservations=0, guests=0))
            tally.reservations += 1
            tally.guests += entry.count
        return [result[day] for day in sorted(result)]


@router.get("/reservations")
def daily(venue_id: str, day: Annotated[date, Query(alias="date")], actor: Employee,
          status: Status | None = None) -> list[BookingEntry]:
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        return [serialize(venue, b) for b in day_entries(session, venue, day)
                if status is None or b.status == status]


@router.get("/slots")
def available_slots(venue_id: str, day: Annotated[date, Query(alias="date")],
                    actor: Employee) -> list[str]:
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        closures = closures_between(
            session, venue.id, utc_boundary(venue, day), utc_boundary(venue, day + timedelta(days=1)),
        )
        zone = ZoneInfo(venue.timezone)
        available = []
        for value in slots(venue, day):
            start = datetime.combine(day, time.fromisoformat(value), zone).astimezone(UTC)
            if not any(item.starts_at <= start < item.ends_at for item in closures):
                available.append(value)
        return available


@router.post("/reservations/search")
def search(venue_id: str, query: Contact, actor: Employee) -> list[BookingEntry]:
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        digits = re.sub(r"[^0-9]", "", query.phone)
        if len(digits) == 4:
            matches = session.scalars(select(Reservation).where(
                Reservation.venue_id == venue.id,
                Reservation.deleted.is_(False),
                Reservation.phone.endswith(digits),
            ).order_by(Reservation.starts_at.desc(), Reservation.id))
            return [serialize(venue, entry) for entry in matches]
        if len(digits) not in (10, 11):
            raise HTTPException(422, "Введите полный номер или последние 4 цифры")
        return [serialize(venue, entry) for entry in phone_entries(session, venue, query.phone)]


@router.post("/guests/lookup")
def guest(venue_id: str, query: Contact, actor: Employee) -> GuestHistory:
    with Session(engine) as session:
        venue = venue_in(session, venue_id)
        entries = phone_entries(session, venue, query.phone)
        profile = session.get(GuestProfile, (venue_id, phone_number(query.phone)))
        return GuestHistory(
            name=profile.name if profile else None,
            visits=sum(b.status == "arrived" for b in entries),
            no_shows=[serialize(venue, b) for b in entries if b.status == "no_show"],
            comments=[serialize(venue, b) for b in entries if b.comment],
        )


def replay_creation(
    session: Session, venue: VenueRecord, existing: Reservation, data: NewBooking, actor: int,
) -> BookingEntry:
    if existing.venue_id != venue.id or existing.created_by != actor or existing.deleted:
        raise HTTPException(409, "Повторный запрос относится к другой брони")
    snapshot = session.scalar(select(AuditEvent.after).where(
        AuditEvent.reservation_id == existing.id,
        AuditEvent.action == "created",
        AuditEvent.actor == actor,
    ).order_by(AuditEvent.id).limit(1))
    try:
        original = BookingEntry.model_validate(snapshot)
    except ValidationError as error:
        raise HTTPException(409, "Не удалось подтвердить первоначальные данные брони") from error
    if original.id != existing.id or original.version != 1:
        raise HTTPException(409, "Не удалось подтвердить первоначальные данные брони")
    if normalize_fields(data) != BookingFields.model_validate(original.model_dump()):
        detail = CreationReplayDetail(
            message="Предыдущий запрос был успешно сохранён, но данные в форме отличаются от первоначальных",
            original=original,
        )
        raise HTTPException(409, detail.model_dump(mode="json"),
                            headers={"X-Booking-Error": "creation_replay_conflict"})
    return serialize(venue, existing)


@router.post("/reservations", status_code=201, responses={
    409: {
        "model": ConflictDetail | CreationReplayConflict,
        "description": "Closed booking period or conflicting request ID",
        "headers": {"X-Booking-Error": {
            "description": "Present when the original and repeated creation requests differ",
            "schema": {"type": "string", "const": "creation_replay_conflict"},
        }},
    },
})
def create(venue_id: str, data: NewBooking, actor: Employee) -> BookingEntry:
    with Session(engine) as session, session.begin():
        # A request UUID is unique across venues. The venue lock alone cannot serialize
        # simultaneous attempts that use the same UUID in different venues.
        session.execute(select(func.pg_advisory_xact_lock(func.hashtextextended(str(data.id), 0))))
        venue = venue_in(session, venue_id, lock=True)
        existing = session.get(Reservation, data.id)
        if existing:
            return replay_creation(session, venue, existing, data, actor)
        booking = Reservation(
            id=data.id, venue_id=venue_id, status="new", created_by=actor,
            created_at=datetime.now(UTC), version=1, schedule_version=1, deleted=False,
        )
        apply_fields(session, venue, booking, data)
        session.add(booking)
        session.flush()
        entry = serialize(venue, booking)
        audit(session, actor, booking, "created", {}, entry.model_dump(mode="json"))
        queue_reminder(session, venue, booking)
        queue_booking_event(session, venue, entry, None)
        return entry


@router.get("/reservations/{booking_id}")
def detail(venue_id: str, booking_id: UUID, actor: Employee) -> BookingEntry:
    with Session(engine) as session:
        return serialize(venue_in(session, venue_id), booking_in(session, venue_id, booking_id))


def update_booking(
    session: Session, venue: VenueRecord, booking: Reservation, actor: int,
    data: BookingChange,
) -> BookingEntry:
    if booking.version != data.version:
        raise HTTPException(409, "Бронь уже изменилась. Откройте её заново",
                            headers={"X-Booking-Error": "version_conflict"})
    before = serialize(venue, booking)
    if data.fields is not None:
        apply_fields(session, venue, booking, data.fields)
    if data.status is not None:
        booking.status = data.status
    if (before.date, before.time) != (local_start(venue, booking).date(),
                                      local_start(venue, booking).time()) or (
        (before.status in REMIND) != (booking.status in REMIND)
    ):
        booking.schedule_version += 1
    if serialize(venue, booking) == before:
        return before
    booking.version += 1
    result = serialize(venue, booking)
    audit(session, actor, booking, "updated", before.model_dump(mode="json"),
          result.model_dump(mode="json"))
    queue_reminder(session, venue, booking)
    queue_booking_event(session, venue, result, before.status)
    return result


@router.patch("/reservations/{booking_id}", responses={
    409: {
        "model": ConflictDetail,
        "description": "Booking version conflict or closed booking period",
        "headers": {"X-Booking-Error": {
            "description": "Present when the supplied booking version is stale",
            "schema": {"type": "string", "const": "version_conflict"},
        }},
    },
})
def change(venue_id: str, booking_id: UUID, data: BookingChange, actor: Employee) -> BookingEntry:
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        return update_booking(session, venue, booking_in(session, venue_id, booking_id), actor, data)


@router.delete("/reservations/{booking_id}", status_code=204, responses={
    409: {"model": ConflictDetail, "description": "Booking version conflict"},
})
def remove(venue_id: str, booking_id: UUID, version: int, actor: Employee) -> None:
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        booking = booking_in(session, venue_id, booking_id)
        if booking.version != version:
            raise HTTPException(409, "Бронь уже изменилась. Откройте её заново")
        booking.deleted = True
        audit(session, actor, booking, "deleted", serialize(venue, booking).model_dump(mode="json"),
              {"deleted": True})


@router.get("/reservations/{booking_id}/history")
def history(venue_id: str, booking_id: UUID, actor: Employee) -> list[HistoryEntry]:
    with Session(engine) as session:
        booking = session.get(Reservation, booking_id)
        if booking is None or booking.venue_id != venue_id:
            raise HTTPException(404, "Бронь не найдена")
        events = session.execute(select(AuditEvent, Staff)
                                 .join(Staff, Staff.telegram_id == AuditEvent.actor)
                                 .where(AuditEvent.reservation_id == booking_id)
                                 .order_by(AuditEvent.id.desc()))
        return [HistoryEntry(
            actor_name=employee.display_name, actor_username=employee.username,
            occurred_at=event.occurred_at, action=event.action, before=event.before, after=event.after,
        ) for event, employee in events]
