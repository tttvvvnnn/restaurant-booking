"""Venue-scoped Desktop aggregates and operational summaries."""

from datetime import date, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import Date, and_, case, cast, extract, func, or_, select
from sqlalchemy.orm import Session

from app.access import desktop_actor
from app.booking import ACTIVE, closures_between, utc_boundary, venue_in
from app.booking_models import Reservation as Booking
from app.booking_models import WebsiteBookingRequest as Intake
from app.booking_models import WebsiteRequestAudit
from app.db import engine
from app.website_requests import ACTIVE_REQUESTS, WEBSITE_REMINDER_KIND, website_due

router = APIRouter(prefix="/api/v1/desktop", tags=["desktop-insights"])
DAY = timedelta(days=1)


def scope(session, request, venue_ids, *, admin=False, single=False):
    staff, _, _, now = desktop_actor(session, request)
    if admin and staff.role != "admin":
        raise HTTPException(403, "Действие доступно администратору")
    ids = list(dict.fromkeys(venue_ids.split(",")))
    if not 1 <= len(ids) <= (1 if single else 2) or (len(ids) > 1 and staff.role != "admin"):
        raise HTTPException(403, "Заведение недоступно")
    # Staff roles are global. Like the existing venue APIs, use the registered venues.
    return staff, [venue_in(session, id_) for id_ in ids], now


def mean(total, count):
    return round(float(total) / float(count), 2) if count else None


def window(venue, period, now, start, end):
    today = now.astimezone(ZoneInfo(venue.timezone)).date()
    week = today - timedelta(days=today.weekday())
    month = today.replace(day=1)
    ranges = {
        "today": (today, today),
        "yesterday": (today - DAY, today - DAY),
        "7d": (today - 6 * DAY, today),
        "30d": (today - 29 * DAY, today),
        "week": (week, today),
        "last_week": (week - 7 * DAY, week - DAY),
        "month": (month, today),
        "last_month": ((month - DAY).replace(day=1), month - DAY),
        "year": (today.replace(month=1, day=1), today),
        "custom": (start, end),
    }
    start, end = ranges[period]
    if (
        not start
        or not end
        or start > end
        or (end - start).days > 365
        or start.year < 1901
        or end.year > 9998
    ):
        raise HTTPException(422, "Выберите диапазон до 366 дней")
    return start, end


Period = Literal[
    "today", "yesterday", "7d", "30d", "week", "last_week", "month", "last_month", "year", "custom"
]


def booking_data(session, venue, start, end, now):
    low, high = utc_boundary(venue, start), utc_boundary(venue, end + DAY)
    created = Booking.created_at.between(low, high) & (Booking.created_at < high)
    visit = (Booking.starts_at >= low) & (Booking.starts_at < high)
    cancelled = or_(Booking.deleted, Booking.status == "cancelled")
    planned = and_(~cancelled, Booking.status.in_((*ACTIVE, "no_show")))
    arrived = planned & (Booking.status == "arrived") & (Booking.starts_at <= now)
    missed = planned & (Booking.status == "no_show") & (Booking.starts_at <= now)
    count = func.count()
    booked, total, guests, cancels, visits, misses, lead = session.execute(
        select(
            count.filter(created),
            count.filter(visit & planned),
            func.coalesce(func.sum(Booking.count).filter(visit & planned), 0),
            count.filter(visit & cancelled),
            count.filter(visit & arrived),
            count.filter(visit & missed),
            func.avg(extract("epoch", Booking.starts_at - Booking.created_at) / 3600).filter(
                visit & planned & (Booking.starts_at >= Booking.created_at)
            ),
        ).where(Booking.venue_id == venue.id, or_(created, visit))
    ).one()
    local = func.timezone(venue.timezone, Booking.starts_at)
    day = cast(local, Date)
    status = case((cancelled, "cancelled"), else_=Booking.status)
    daily = session.execute(
        select(
            day,
            count.filter(planned),
            func.coalesce(func.sum(Booking.count).filter(planned), 0),
            count.filter(cancelled),
            count.filter(missed),
        )
        .where(Booking.venue_id == venue.id, visit)
        .group_by(day)
        .order_by(day)
    )
    duration = end - start
    by_day = {d: [b, g, c, m] for d, b, g, c, m in daily}
    weekday, hour = extract("isodow", local), extract("hour", local)
    cells = session.execute(
        select(weekday, hour, count, func.sum(Booking.count))
        .where(Booking.venue_id == venue.id, visit, planned)
        .group_by(weekday, hour)
    ).all()
    size = case((Booking.count <= 2, "1–2"), (Booking.count <= 4, "3–4"), else_="5+")

    def breakdown(group, *filters):
        return dict(
            session.execute(
                select(group, count)
                .where(Booking.venue_id == venue.id, visit, *filters)
                .group_by(group)
            ).all()
        )

    return {
        "metrics": {
            "created": booked,
            "planned": total,
            "guests": guests,
            "party": mean(guests, total),
            "cancelled": cancels,
            "cancellation_rate": mean(100 * cancels, total + cancels),
            "arrived": visits,
            "no_show": misses,
            "no_show_rate": mean(100 * misses, visits + misses),
            "lead_hours": round(float(lead), 2) if lead is not None else None,
        },
        "daily": [
            [d, *by_day.get(d, [0, 0, 0, 0])]
            for d in (start + i * DAY for i in range(duration.days + 1))
        ],
        "heat": [[int(d), int(h), b, g] for d, h, b, g in cells],
        "sizes": breakdown(size, planned),
        "statuses": breakdown(status),
    }


def intake_data(session, venue, start, end, now):
    low, high = utc_boundary(venue, start), utc_boundary(venue, end + DAY)
    cohort = (Intake.venue_id == venue.id, Intake.created_at >= low, Intake.created_at < high)
    pending = Intake.status.in_(ACTIVE_REQUESTS) & (Intake.starts_at > now)
    first = (
        select(
            WebsiteRequestAudit.request_id,
            func.min(WebsiteRequestAudit.occurred_at)
            .filter(WebsiteRequestAudit.actor.is_not(None))
            .label("handled"),
            func.min(WebsiteRequestAudit.occurred_at)
            .filter(WebsiteRequestAudit.action == "confirmed")
            .label("confirmed"),
            func.count().filter(WebsiteRequestAudit.action == "restore").label("restored"),
        )
        .join(Intake, Intake.id == WebsiteRequestAudit.request_id)
        .where(*cohort)
        .group_by(WebsiteRequestAudit.request_id)
        .subquery()
    )
    count = func.count()
    (
        total,
        waiting,
        confirmed,
        rejected,
        linked,
        handled,
        restored,
        first_minutes,
        confirm_minutes,
        arrived,
    ) = session.execute(
        select(
            count,
            count.filter(pending),
            count.filter(Intake.status == "confirmed"),
            count.filter(Intake.status == "rejected"),
            count.filter(Intake.reservation_id.is_not(None)),
            func.count(first.c.handled),
            func.coalesce(func.sum(first.c.restored), 0),
            func.avg(extract("epoch", first.c.handled - Intake.created_at) / 60),
            func.avg(extract("epoch", first.c.confirmed - Intake.created_at) / 60),
            count.filter(
                (Booking.status == "arrived") & ~Booking.deleted & (Booking.starts_at <= now)
            ),
        )
        .select_from(Intake)
        .outerjoin(first, first.c.request_id == Intake.id)
        .outerjoin(Booking, Booking.id == Intake.reservation_id)
        .where(*cohort)
    ).one()
    overdue = sum(
        website_due(venue, row, WEBSITE_REMINDER_KIND) <= now
        for row in session.scalars(select(Intake).where(*cohort, pending)).yield_per(200)
    )
    return {
        "received": total,
        "pending": waiting,
        "confirmed": confirmed,
        "rejected": rejected,
        "linked": linked,
        "processed": handled,
        "restored": restored,
        "arrived": arrived,
        "overdue": overdue,
        "conversion": mean(linked * 100, total),
        "first_minutes": round(float(first_minutes), 2) if first_minutes is not None else None,
        "confirm_minutes": round(float(confirm_minutes), 2)
        if confirm_minutes is not None
        else None,
    }


def guest_data(session, venue, start, end):
    low, high = utc_boundary(venue, start), utc_boundary(venue, end + DAY)
    cohort = (
        select(
            Booking.phone,
            Booking.starts_at,
            func.lag(Booking.starts_at)
            .over(partition_by=Booking.phone, order_by=(Booking.starts_at, Booking.id))
            .label("previous"),
        )
        .where(
            Booking.venue_id == venue.id,
            Booking.starts_at < high,
            ~Booking.deleted,
            Booking.status.in_((*ACTIVE, "no_show")),
        )
        .subquery()
    )
    guests = (
        select(
            func.count().label("bookings"),
            func.bool_or(cohort.c.previous < low).label("returning"),
            func.sum(extract("epoch", cohort.c.starts_at - cohort.c.previous) / 86400).label(
                "days"
            ),
            func.count(cohort.c.previous).label("intervals"),
        )
        .where(cohort.c.starts_at >= low)
        .group_by(cohort.c.phone)
        .subquery()
    )
    unique, repeat, bookings, days, intervals = session.execute(
        select(
            func.count(),
            func.count().filter(guests.c.returning),
            func.coalesce(func.sum(guests.c.bookings), 0),
            func.sum(guests.c.days),
            func.coalesce(func.sum(guests.c.intervals), 0),
        )
    ).one()
    size = case((guests.c.bookings == 1, "1"), (guests.c.bookings == 2, "2"), else_="3+")
    return {
        "unique": unique,
        "new": unique - repeat,
        "repeat": repeat,
        "repeat_rate": mean(repeat * 100, unique),
        "frequency": mean(bookings, unique),
        "interval": mean(float(days or 0), intervals),
        "distribution": dict(session.execute(select(size, func.count()).group_by(size)).all()),
    }


@router.get("/analytics")
def analytics(
    request: Request,
    venues: str,
    period: Period = "7d",
    start: date | None = None,
    end: date | None = None,
    compare: bool = False,
    view: Literal["bookings", "requests", "guests"] = "bookings",
):
    with Session(engine) as session:
        _, records, now = scope(session, request, venues, admin=True)
        results = []
        for venue in records:
            low, high = window(venue, period, now, start, end)

            def aggregate(first, last, venue=venue):
                if view == "bookings":
                    return booking_data(session, venue, first, last, now)
                if view == "requests":
                    return intake_data(session, venue, first, last, now)
                return guest_data(session, venue, first, last)

            results.append(
                {
                    "id": venue.id,
                    "name": venue.name,
                    "start": low,
                    "end": high,
                    "data": aggregate(low, high),
                    "previous": aggregate(low - (high - low + DAY), low - DAY) if compare else None,
                }
            )
        return results


@router.get("/overview")
def overview(request: Request, venues: str):
    with Session(engine) as session:
        _, (venue,), now = scope(session, request, venues, single=True)
        today = now.astimezone(ZoneInfo(venue.timezone)).date()
        start, end = utc_boundary(venue, today), utc_boundary(venue, today + DAY)
        bookings = booking_data(session, venue, today, today, now)
        previous = today - 7 * DAY
        last_week = booking_data(session, venue, previous, previous, now)
        pending = list(
            session.scalars(
                select(Intake)
                .where(
                    Intake.venue_id == venue.id,
                    Intake.status.in_(ACTIVE_REQUESTS),
                    Intake.starts_at > now,
                )
                .order_by(Intake.created_at)
            )
        )
        return {
            "date": today,
            "metrics": bookings["metrics"],
            "hours": bookings["heat"],
            "previous": last_week["metrics"]["planned"],
            "pending": len(pending),
            "new": sum(row.status == "new" for row in pending),
            "overdue": [
                row.id for row in pending if website_due(venue, row, WEBSITE_REMINDER_KIND) <= now
            ],
            "schedule": venue.hours[today.weekday()],
            "closures": [
                {
                    "id": row.id,
                    "title": row.title,
                    "starts_at": row.starts_at.astimezone(ZoneInfo(venue.timezone)),
                    "ends_at": row.ends_at.astimezone(ZoneInfo(venue.timezone)),
                    "all_day": row.all_day,
                }
                for row in closures_between(session, venue.id, start, end)
            ],
        }
