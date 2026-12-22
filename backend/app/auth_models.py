from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import BigInteger, DateTime, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class OIDCIdentity(Base):
    __tablename__ = "staff_oidc_identity"
    __table_args__ = (UniqueConstraint("issuer", "client_id", "staff_id"),)

    issuer: Mapped[str] = mapped_column(String(160), primary_key=True)
    client_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    subject: Mapped[str] = mapped_column(String(255), primary_key=True)
    staff_id: Mapped[int] = mapped_column(BigInteger, ForeignKey("staff.telegram_id"))
    linked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class DesktopSession(Base):
    __tablename__ = "staff_desktop_session"
    __table_args__ = (Index("ix_desktop_session_staff", "staff_id", "revoked_at", "expires_at"),)

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    staff_id: Mapped[int] = mapped_column(BigInteger, ForeignKey("staff.telegram_id"))
    token_digest: Mapped[str] = mapped_column(String(64), unique=True)
    epoch: Mapped[int] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_interaction_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class OIDCAttempt(Base):
    __tablename__ = "staff_oidc_attempt"

    state_digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    binding_digest: Mapped[str] = mapped_column(String(64), index=True)
    verifier: Mapped[str | None] = mapped_column(String(128))
    nonce: Mapped[str | None] = mapped_column(String(128))
    mode: Mapped[str] = mapped_column(String(12))
    client_id: Mapped[str] = mapped_column(String(128))
    initiated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    smoke_key: Mapped[str | None] = mapped_column(String(64), unique=True)
    smoke_id: Mapped[str | None] = mapped_column(String(64))
    smoke_subject: Mapped[str | None] = mapped_column(String(64))
    smoke_stable: Mapped[bool | None]


class MiniAppProof(Base):
    __tablename__ = "staff_mini_app_proof"

    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
