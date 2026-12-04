import os

from sqlalchemy import URL, BigInteger, Boolean, CheckConstraint, String, create_engine, false
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

database_url = URL.create(
    "postgresql+psycopg",
    username=os.getenv("POSTGRES_USER", "booking"),
    password=os.getenv("POSTGRES_PASSWORD"),
    host=os.getenv("POSTGRES_HOST", "localhost"),
    port=int(os.getenv("POSTGRES_PORT", "5432")),
    database=os.getenv("POSTGRES_DB", "booking"),
    query={"connect_timeout": "5"},
)
engine = create_engine(database_url, pool_pre_ping=True)


class Base(DeclarativeBase):
    pass


class Staff(Base):
    __tablename__ = "staff"
    __table_args__ = (CheckConstraint("role IN ('admin', 'waiter')", name="staff_role_valid"),)

    telegram_id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    role: Mapped[str] = mapped_column(String(10))
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    display_name: Mapped[str | None] = mapped_column(String(160))
    username: Mapped[str | None] = mapped_column(String(64))
    requested: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
