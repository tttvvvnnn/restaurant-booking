import argparse
import json
import os
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from urllib.error import URLError
from urllib.request import urlopen
from zoneinfo import ZoneInfo

from sqlalchemy import ColumnElement, and_, or_, select, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.booking import REMIND
from app.booking_models import NotificationJob, NotificationWorker, Reservation, VenueRecord
from app.db import engine
from app.notification_health import DELAY_SECONDS, FAILURE_THRESHOLD, WORKER_NAME, worker_state
from app.notification_settings import enabled
from app.notifications import (
    current_booking_event,
    current_closure_event,
    current_website_request,
    planned_delivery,
)
from app.website_requests import WEBSITE_REQUEST_EVENT_KIND


@dataclass
class Queue:
    chat_configured: bool
    pending: int = 0
    ready: int = 0
    processing: int = 0
    repeated_errors: int = 0
    overdue: int = 0
    rate_limited: int = 0
    needs_attention: int = 0
    oldest_seconds: int | None = None
    errors: dict[str, int] = field(default_factory=dict)


def venue_queue(session: Session, venue: VenueRecord, now: datetime) -> Queue:
    result = Queue(chat_configured=bool(venue.chat_id))
    if not result.chat_configured:
        return result
    today = now.astimezone(ZoneInfo(venue.timezone)).date()
    flags = venue.booking_notifications
    scope: list[ColumnElement[bool]] = [NotificationJob.event_kind.is_not(None)]
    if enabled(flags, "digest"):
        scope.append(NotificationJob.digest_date == today)
    if enabled(flags, "reminder"):
        scope.append(and_(
            NotificationJob.event_kind.is_(None), NotificationJob.digest_date.is_(None),
            Reservation.venue_id == venue.id, Reservation.deleted.is_(False),
            Reservation.status.in_(REMIND), Reservation.schedule_version == NotificationJob.schedule_version,
            Reservation.starts_at > now,
        ))
    jobs = session.scalars(
        select(NotificationJob).outerjoin(Reservation, Reservation.id == NotificationJob.reservation_id)
        .where(NotificationJob.venue_id == venue.id, NotificationJob.finished.is_(False), or_(*scope))
        .execution_options(yield_per=100),
    )
    for job in jobs:
        if job.event_kind == WEBSITE_REQUEST_EVENT_KIND:
            if current_website_request(session, venue, job, now) is None:
                continue
        elif job.event_kind and job.event_kind.startswith("closure_"):
            if current_closure_event(session, venue, job, include_overlap=False) is None:
                continue
        elif job.event_kind and current_booking_event(session, venue, job, now, "diagnostics") is None:
            continue
        planned = planned_delivery(session, venue, job)
        age = max(0, int((now - planned).total_seconds()))
        claimed = job.claim_until is not None and job.claim_until > now
        rate_limited = job.retry_until is not None and job.retry_until > now
        result.pending += 1
        result.oldest_seconds = max(age, result.oldest_seconds or 0)
        result.processing += int(claimed)
        result.rate_limited += int(rate_limited)
        result.ready += int(not claimed and not rate_limited and max(planned, job.due_at) <= now)
        result.overdue += int(not rate_limited and age >= DELAY_SECONDS)
        result.repeated_errors += int(job.attempts >= FAILURE_THRESHOLD)
        result.needs_attention += int(job.last_error in ("forbidden", "bad_request"))
        if job.last_error:
            result.errors[job.last_error] = result.errors.get(job.last_error, 0) + 1
    return result


def check_api(base: str) -> dict[str, str]:
    states = {}
    for name in ("live", "ready"):
        try:
            with urlopen(f"{base.rstrip('/')}/api/health/{name}", timeout=3) as response:
                states[name] = "ok" if response.status == 200 else "unavailable"
        except (URLError, TimeoutError, ValueError):
            states[name] = "unavailable"
    return states


def report(api: dict[str, str], now: datetime, configured: bool) -> dict[str, object]:
    try:
        with Session(engine) as session:
            # The operator command should exit cleanly rather than wait on a blocked database.
            session.execute(text("SET LOCAL statement_timeout = '5s'"))
            worker = session.get(NotificationWorker, WORKER_NAME)
            state = worker_state(worker, now, configured)
            venues = {
                venue.id: asdict(venue_queue(session, venue, now))
                for venue in session.scalars(select(VenueRecord).order_by(VenueRecord.id))
            }
    except SQLAlchemyError:
        return {"api": api, "postgres": "unavailable", "worker": {"state": "unknown"}, "status": "degraded"}
    degraded = (any(value != "ok" for value in api.values())
                or state not in ("idle", "processing", "starting", "not_configured")
                or any(venue["overdue"] or venue["needs_attention"] or venue["repeated_errors"] for venue in venues.values()))
    return {
        "status": "degraded" if degraded else "ok",
        "api": api,
        "postgres": "ok",
        "worker": {
            "state": state,
            "started_at": worker.started_at if worker else None,
            "last_cycle_at": worker.cycle_at if worker else None,
            "last_progress_at": worker.progress_at if worker else None,
            "last_delivery_at": worker.delivered_at if worker else None,
        },
        "venues": venues,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Internal booking service diagnostics")
    parser.add_argument("--api-url", default="http://127.0.0.1:8000")
    args = parser.parse_args()
    data = report(check_api(args.api_url), datetime.now(UTC), bool(os.environ.get("BOT_TOKEN")))
    print(json.dumps(data, indent=2, default=str))
    return int(data["status"] != "ok")


if __name__ == "__main__":
    raise SystemExit(main())
