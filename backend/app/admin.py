from datetime import time, timedelta
from typing import Annotated

from fastapi import APIRouter, HTTPException, Path
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import ColumnElement, or_, select, text, update
from sqlalchemy.orm import Session

from app.access import Administrator, Role, db_now
from app.booking import ConflictDetail, venue_in
from app.booking_models import NotificationJob, Reservation, VenueRecord
from app.db import Staff, engine
from app.desktop_events import SettingsAudit
from app.notification_messages import TRANSITIONS
from app.notification_settings import LEGACY_TRANSITIONS, BookingNotifications
from app.website_requests import reschedule_website_jobs

router = APIRouter(prefix="/api/v1")
Clock = Annotated[str, Field(pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]
StaffId = Annotated[int, Path(gt=0, lt=2**52)]


class Hours(BaseModel):
    opens: Clock
    closes: Clock


class Settings(BaseModel):
    version: int = Field(ge=1)
    hours: list[Hours | None] = Field(min_length=7, max_length=7)
    step: int = Field(ge=5, le=120)
    chat_id: str | None = Field(default=None, pattern=r"^-[1-9][0-9]{0,15}$")
    digest_at: Clock
    reminder_minutes: int = Field(ge=1, le=1440)
    booking_notifications: BookingNotifications | None = None

    @field_validator("hours")
    @classmethod
    def check_hours(cls, hours: list[Hours | None]) -> list[Hours | None]:
        if any(day and day.opens == day.closes for day in hours):
            raise ValueError("Открытие и закрытие должны различаться")
        return hours


class StaffRole(BaseModel):
    role: Role


class Person(StaffRole):
    telegram_id: str
    display_name: str | None
    username: str | None
    active: bool


def settings_view(venue: VenueRecord) -> Settings:
    return Settings.model_validate({
        "version": venue.settings_version,
        "hours": venue.hours, "step": venue.step,
        "chat_id": str(venue.chat_id) if venue.chat_id else None,
        "digest_at": venue.digest_at.strftime("%H:%M"),
        "reminder_minutes": venue.reminder_minutes,
        "booking_notifications": BookingNotifications.model_validate(venue.booking_notifications),
    })


@router.get("/venues/{venue_id}/settings")
def read_settings(venue_id: str, actor: Administrator) -> Settings:
    with Session(engine) as session:
        return settings_view(venue_in(session, venue_id))


@router.patch("/venues/{venue_id}/settings", responses={
    409: {
        "model": ConflictDetail,
        "description": "Settings version conflict",
        "headers": {"X-Booking-Error": {
            "required": True, "schema": {"type": "string", "const": "settings_version_conflict"},
        }},
    },
})
def change_settings(venue_id: str, data: Settings, actor: Administrator) -> Settings:
    with Session(engine) as session, session.begin():
        venue = venue_in(session, venue_id, lock=True)
        current = settings_view(venue)
        if data.version != current.version:
            raise HTTPException(
                409, "Настройки были изменены",
                headers={"X-Booking-Error": "settings_version_conflict"},
            )
        if data.booking_notifications is None:
            data.booking_notifications = current.booking_notifications
        elif current.booking_notifications is not None:
            data.booking_notifications = BookingNotifications.model_validate({
                **current.booking_notifications.model_dump(),
                **data.booking_notifications.model_dump(exclude_unset=True),
            })
        if data == current:
            return current

        changed = ", ".join(field for field in type(data).model_fields if getattr(data, field) != getattr(current, field))
        session.add(SettingsAudit(venue_id=venue_id, actor=actor, occurred_at=db_now(session), fields=changed))
        venue.settings_version += 1
        venue.hours = [h.model_dump() if h else None for h in data.hours]
        if data.hours != current.hours:
            reschedule_website_jobs(session, venue)
        venue.step = data.step
        venue.chat_id = int(data.chat_id) if data.chat_id else None
        venue.digest_at = time.fromisoformat(data.digest_at)
        venue.reminder_minutes = data.reminder_minutes
        if (data.booking_notifications is not None
                and data.booking_notifications != current.booking_notifications):
            flags = data.booking_notifications.model_dump()
            disabled = [kind for kind, enabled in flags.items() if not enabled]
            # Keep the older worker's combined flag usable when rolling back a release.
            legacy = any(flags[kind] for kind in LEGACY_TRANSITIONS)
            venue.booking_notifications = {**flags, "status_changed": legacy}
            if not legacy:
                disabled.append("status_changed")
            pending = (NotificationJob.venue_id == venue_id, NotificationJob.finished.is_(False))
            if not flags["changed"]:
                session.execute(update(NotificationJob).where(
                    *pending, NotificationJob.event_kind.is_not(None),
                ).values(includes_changes=False))
            if disabled:
                scope: ColumnElement[bool] = NotificationJob.event_kind.in_(disabled)
                legacy_statuses = [status for status, kind in TRANSITIONS.items() if
                                   kind in LEGACY_TRANSITIONS and kind in disabled]
                if legacy_statuses and legacy:
                    scope = or_(scope, (NotificationJob.event_kind == "status_changed") &
                                NotificationJob.reservation_id.in_(
                                    select(Reservation.id).where(Reservation.status.in_(legacy_statuses)),
                                ))
                if flags["changed"]:
                    session.execute(update(NotificationJob).where(
                        *pending, scope, NotificationJob.reservation_id.is_not(None),
                        NotificationJob.event_kind.not_in(("created", "deleted")),
                        NotificationJob.includes_changes.is_not(False),
                    ).values(event_kind="changed"))
                session.execute(update(NotificationJob).where(*pending, scope).values(finished=True))
        if data.reminder_minutes != current.reminder_minutes:
            jobs = session.scalars(select(NotificationJob).where(
                NotificationJob.venue_id == venue.id,
                NotificationJob.finished.is_(False),
                NotificationJob.reservation_id.is_not(None),
                NotificationJob.event_kind.is_(None),
            ))
            for job in jobs:
                booking = session.get(Reservation, job.reservation_id)
                if booking:
                    job.planned_at = booking.starts_at - timedelta(minutes=data.reminder_minutes)
                    job.due_at = max(job.planned_at, job.due_at) if job.last_error else job.planned_at
        return settings_view(venue)


@router.get("/staff")
def people(actor: Administrator) -> list[Person]:
    with Session(engine) as session:
        people = session.scalars(select(Staff).where(or_(Staff.active, Staff.requested))
                                 .order_by(Staff.active.desc(), Staff.display_name, Staff.telegram_id))
        return [Person.model_validate({
            "telegram_id": str(p.telegram_id), "role": p.role, "display_name": p.display_name,
            "username": p.username, "active": p.active,
        }) for p in people]


def lock_staff(session: Session, actor: int) -> None:
    session.execute(text("SELECT pg_advisory_xact_lock(749210)"))
    caller = session.get(Staff, actor)
    if not caller or not caller.active or caller.role != "admin":
        raise HTTPException(403, "Действие доступно администратору")


def preserve_admin(session: Session, person: Staff) -> None:
    other_admin = session.scalar(select(Staff.telegram_id).where(
        Staff.telegram_id != person.telegram_id,
        Staff.active.is_(True), Staff.role == "admin",
    ).limit(1))
    if person.active and person.role == "admin" and other_admin is None:
        raise HTTPException(409, "Должен остаться хотя бы один администратор")


@router.put("/staff/{telegram_id}", status_code=204, responses={
    409: {"model": ConflictDetail, "description": "At least one administrator must remain active"},
})
def grant(telegram_id: StaffId, data: StaffRole, actor: Administrator) -> None:
    with Session(engine) as session, session.begin():
        lock_staff(session, actor)
        person = session.get(Staff, telegram_id)
        if person is None or not (person.active or person.requested):
            raise HTTPException(404, "Сотрудник должен сначала нажать /start в боте")
        if data.role != "admin":
            preserve_admin(session, person)
        person.role = data.role
        person.active = True
        person.requested = False


@router.delete("/staff/{telegram_id}", status_code=204, responses={
    409: {"model": ConflictDetail, "description": "At least one administrator must remain active"},
})
def revoke(telegram_id: StaffId, actor: Administrator) -> None:
    with Session(engine) as session, session.begin():
        lock_staff(session, actor)
        person = session.get(Staff, telegram_id)
        if person:
            preserve_admin(session, person)
            if person.active:
                person.session_epoch += 1
                person.auth_not_before = db_now(session)
            person.active = False
            person.requested = False
