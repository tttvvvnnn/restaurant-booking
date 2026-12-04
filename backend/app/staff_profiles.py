from sqlalchemy import case
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.db import Staff, engine


def record_profile(
    telegram_id: int,
    first_name: str,
    last_name: str | None,
    username: str | None,
    *,
    request_access: bool,
) -> bool:
    name = " ".join(part.strip() for part in (first_name, last_name) if part and part.strip())
    profile = insert(Staff).values(
        telegram_id=telegram_id,
        role="waiter",
        active=False,
        requested=request_access,
        display_name=name[:160] or None,
        username=username[:64] if username else None,
    )
    updates = {
        "display_name": profile.excluded.display_name,
        "username": profile.excluded.username,
        "requested": case((Staff.active.is_(True), False), else_=Staff.requested)
        if not request_access else Staff.active.is_(False),
    }
    with Session(engine) as session, session.begin():
        return bool(session.scalar(profile.on_conflict_do_update(
            index_elements=[Staff.telegram_id], set_=updates,
        ).returning(Staff.active)))
