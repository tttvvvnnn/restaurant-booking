import os

from sqlalchemy.dialects.postgresql import insert

from app.db import Staff, engine


def main() -> None:
    owner = os.getenv("OWNER_TELEGRAM_ID")
    if not owner:
        return
    with engine.begin() as connection:
        connection.execute(
            insert(Staff)
            .values(telegram_id=int(owner), role="admin", active=True)
            .on_conflict_do_nothing(index_elements=[Staff.telegram_id])
        )


if __name__ == "__main__":
    main()
