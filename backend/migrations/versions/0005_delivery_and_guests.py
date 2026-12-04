"""Persist notification delivery and guest profiles."""

import sqlalchemy as sa
from alembic import op

revision = "0005_delivery_and_guests"
down_revision = "0004_venue_names"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("notification_jobs", sa.Column("claim_id", sa.Uuid()))
    op.add_column("notification_jobs", sa.Column("claim_until", sa.DateTime(timezone=True)))
    op.add_column("notification_jobs", sa.Column("sent_messages", sa.JSON()))
    op.add_column("notification_jobs", sa.Column("digest_chunks", sa.JSON()))
    op.add_column("notification_jobs", sa.Column("digest_chat_id", sa.BigInteger()))
    op.add_column("notification_jobs", sa.Column("digest_offset", sa.Integer()))
    op.create_table(
        "guests",
        sa.Column("venue_id", sa.String(24), sa.ForeignKey("venues.id"), primary_key=True),
        sa.Column("phone", sa.String(12), primary_key=True),
        sa.Column("name", sa.String(160), nullable=False),
    )
    op.execute("""
        INSERT INTO guests (venue_id, phone, name)
        SELECT DISTINCT ON (venue_id, phone) venue_id, phone, name
        FROM reservations WHERE status = 'arrived' AND NOT deleted
        ORDER BY venue_id, phone, starts_at DESC, id
    """)
    # Keep profiles consistent even if a deploy rolls back to the preceding application image.
    op.execute("""
        CREATE FUNCTION refresh_restaurant_guest(target_venue varchar, target_phone varchar)
        RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
            INSERT INTO guests (venue_id, phone, name)
            SELECT venue_id, phone, name FROM reservations
            WHERE venue_id = target_venue AND phone = target_phone
              AND status = 'arrived' AND NOT deleted
            ORDER BY starts_at DESC, id LIMIT 1
            ON CONFLICT (venue_id, phone) DO UPDATE SET name = EXCLUDED.name;
            IF NOT FOUND THEN
                DELETE FROM guests WHERE venue_id = target_venue AND phone = target_phone;
            END IF;
        END;
        $$
    """)
    op.execute("""
        CREATE FUNCTION sync_restaurant_guest() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_OP <> 'DELETE' AND NEW.status = 'arrived' AND NOT NEW.deleted THEN
                PERFORM refresh_restaurant_guest(NEW.venue_id, NEW.phone);
            END IF;
            IF TG_OP <> 'INSERT' AND OLD.status = 'arrived' AND NOT OLD.deleted THEN
                IF TG_OP = 'DELETE' OR NEW.status <> 'arrived' OR NEW.deleted
                   OR (OLD.venue_id, OLD.phone) <> (NEW.venue_id, NEW.phone) THEN
                    PERFORM refresh_restaurant_guest(OLD.venue_id, OLD.phone);
                END IF;
            END IF;
            RETURN NULL;
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER reservation_guest_profile
        AFTER INSERT OR DELETE OR UPDATE OF phone, status, deleted, venue_id, name, starts_at
        ON reservations FOR EACH ROW EXECUTE FUNCTION sync_restaurant_guest()
    """)


def downgrade() -> None:
    op.execute("DROP TRIGGER reservation_guest_profile ON reservations")
    op.execute("DROP FUNCTION sync_restaurant_guest()")
    op.execute("DROP FUNCTION refresh_restaurant_guest(varchar, varchar)")
    op.drop_table("guests")
    for column in (
        "digest_offset", "digest_chat_id", "digest_chunks", "sent_messages", "claim_until",
        "claim_id",
    ):
        op.drop_column("notification_jobs", column)
