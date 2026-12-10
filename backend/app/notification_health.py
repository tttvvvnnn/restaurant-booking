import json
import logging
from datetime import datetime
from uuid import UUID

from sqlalchemy import update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.booking_models import NotificationWorker
from app.db import engine

WORKER_NAME = "notifications"
HEARTBEAT_SECONDS = 120
DELAY_SECONDS = 300
FAILURE_THRESHOLD = 3


def event_log(logger: logging.Logger, level: int, event: str, **fields: str | int) -> None:
    logger.log(level, "%s", json.dumps({"event": event, **fields}, sort_keys=True))


def start_worker(instance: UUID, now: datetime) -> None:
    state = {"instance": instance, "started_at": now, "progress_at": now,
             "cycle_at": None, "state": "starting"}
    with Session(engine) as session, session.begin():
        session.execute(insert(NotificationWorker).values(name=WORKER_NAME, **state)
                        .on_conflict_do_update(index_elements=[NotificationWorker.name], set_=state))


def progress(session: Session, instance: UUID, now: datetime, *, state: str,
             cycled: bool = False, delivered: bool = False) -> None:
    values: dict[str, datetime | str] = {"progress_at": now, "state": state}
    if cycled:
        values["cycle_at"] = now
    if delivered:
        values["delivered_at"] = now
    session.execute(update(NotificationWorker).where(
        NotificationWorker.name == WORKER_NAME, NotificationWorker.instance == instance,
    ).values(**values))


def save_progress(instance: UUID, now: datetime, state: str, *, cycled: bool = False) -> None:
    with Session(engine) as session, session.begin():
        progress(session, instance, now, state=state, cycled=cycled)


def worker_state(worker: NotificationWorker | None, now: datetime, configured: bool) -> str:
    if not configured or (worker and worker.state == "not_configured"):
        return "not_configured"
    if worker is None:
        return "stopped"
    if worker.state == "bad_token":
        return "bad_token"
    if now.timestamp() - worker.progress_at.timestamp() >= HEARTBEAT_SECONDS:
        return "stalled" if worker.state in ("starting", "processing") else "stopped"
    return worker.state
