"""Link confirmed website requests to their staff-created reservation."""

import sqlalchemy as sa
from alembic import op

revision = "0012_website_request_link"
down_revision = "0011_website_booking_requests"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("website_booking_requests", sa.Column("reservation_id", sa.Uuid()))
    op.create_foreign_key(
        "fk_website_requests_reservation_id", "website_booking_requests", "reservations",
        ["reservation_id"], ["id"],
    )
    op.create_unique_constraint(
        "uq_website_requests_reservation_id", "website_booking_requests", ["reservation_id"],
    )


def downgrade() -> None:
    op.drop_constraint(
        "uq_website_requests_reservation_id", "website_booking_requests", type_="unique",
    )
    op.drop_constraint(
        "fk_website_requests_reservation_id", "website_booking_requests", type_="foreignkey",
    )
    op.drop_column("website_booking_requests", "reservation_id")
