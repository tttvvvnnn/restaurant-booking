from datetime import datetime
from uuid import UUID

from sqlalchemy import BigInteger, DateTime, ForeignKey, ForeignKeyConstraint, String, Uuid
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class CmsSection(Base):
    __tablename__ = "cms_section"

    site_id: Mapped[str] = mapped_column(ForeignKey("venues.id"), primary_key=True)
    key: Mapped[str] = mapped_column(String(24), primary_key=True)
    revision: Mapped[int] = mapped_column(BigInteger)
    data: Mapped[dict[str, object]] = mapped_column(JSONB)
    updated_by: Mapped[int | None] = mapped_column(ForeignKey("staff.telegram_id"))
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class CmsSectionRevision(Base):
    __tablename__ = "cms_section_revision"
    __table_args__ = (
        ForeignKeyConstraint(
            ["site_id", "key"], ["cms_section.site_id", "cms_section.key"], ondelete="CASCADE"
        ),
    )
    site_id: Mapped[str] = mapped_column(String(24), primary_key=True)
    key: Mapped[str] = mapped_column(String(24), primary_key=True)
    revision: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    data: Mapped[dict[str, object]] = mapped_column(JSONB)
    actor: Mapped[int | None] = mapped_column(ForeignKey("staff.telegram_id"))
    saved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class CmsSave(Base):
    __tablename__ = "cms_save"
    __table_args__ = (
        ForeignKeyConstraint(
            ["site_id", "key"], ["cms_section.site_id", "cms_section.key"], ondelete="CASCADE"
        ),
    )
    site_id: Mapped[str] = mapped_column(String(24), primary_key=True)
    key: Mapped[str] = mapped_column(String(24), primary_key=True)
    actor: Mapped[int] = mapped_column(ForeignKey("staff.telegram_id"), primary_key=True)
    request_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    payload_digest: Mapped[str] = mapped_column(String(64))
    result: Mapped[dict[str, object]] = mapped_column(JSONB)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class CmsPreview(Base):
    __tablename__ = "cms_preview"

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    site_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    staff_id: Mapped[int] = mapped_column(ForeignKey("staff.telegram_id"))
    session_id: Mapped[UUID] = mapped_column(ForeignKey("staff_desktop_session.id", ondelete="CASCADE"))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    snapshot: Mapped[dict[str, object]] = mapped_column(JSONB)
