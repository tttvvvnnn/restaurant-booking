from datetime import datetime
from uuid import UUID

from sqlalchemy import DateTime, ForeignKey, Index, String, UniqueConstraint, Uuid
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class CmsPublication(Base):
    __tablename__ = "cms_publication"
    __table_args__ = (
        UniqueConstraint("site_id", "version"),
        UniqueConstraint("site_id", "request_id"),
        Index("ix_cms_publication_site_state", "site_id", "state"),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    site_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    actor: Mapped[int | None] = mapped_column(ForeignKey("staff.telegram_id"))
    author: Mapped[str | None] = mapped_column(String(160))
    version: Mapped[str] = mapped_column(String(17))
    base_version: Mapped[str] = mapped_column(String(17))
    state: Mapped[str] = mapped_column(String(16))
    snapshot: Mapped[dict[str, object] | None] = mapped_column(JSONB(none_as_null=True))
    revisions: Mapped[dict[str, int]] = mapped_column(JSONB)
    changes: Mapped[list[dict[str, object]]] = mapped_column(JSONB)
    sections: Mapped[list[str]] = mapped_column(JSONB)
    request_id: Mapped[UUID | None] = mapped_column(Uuid)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class CmsPublicationAudit(Base):
    __tablename__ = "cms_publication_audit"
    __table_args__ = (Index("ix_cms_publication_audit_site_time", "site_id", "created_at"),)

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    site_id: Mapped[str] = mapped_column(ForeignKey("venues.id"))
    publication_id: Mapped[UUID | None] = mapped_column(ForeignKey("cms_publication.id"))
    actor: Mapped[int | None] = mapped_column(ForeignKey("staff.telegram_id"))
    author: Mapped[str | None] = mapped_column(String(160))
    action: Mapped[str] = mapped_column(String(24))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    data: Mapped[dict[str, object]] = mapped_column(JSONB)
