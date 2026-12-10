from datetime import date, datetime, time
from uuid import uuid4

import pytest

from app.booking import BookingEntry
from app.closures import ClosureEntry
from app.notification_messages import (
    DIGEST_LIMIT,
    TITLES,
    booking_changes,
    booking_message,
    closure_message,
    digest_messages,
    plain,
    quantity,
)

DAY = date(2026, 12, 25)
VENUE = "Ресторан <&>"
BOOKING = BookingEntry(
    id=uuid4(), version=1, name="Дмитрий <b>&", phone="+70000000001", comment="Скрытая заметка",
    date=DAY, time=time(18), count=5, status="new",
)
CLOSURE = ClosureEntry(
    id=uuid4(), version=1, title="Корпоратив <&>", starts_at=datetime(2026, 12, 25, 18),
    ends_at=datetime(2026, 12, 26, 1), comment="Скрытая заметка", all_day=False,
)


@pytest.mark.parametrize(("n", "index"), [
    (0, 2), (1, 0), (2, 1), (4, 1), (5, 2), (11, 2),
    (12, 2), (14, 2), (21, 0), (22, 1), (25, 2),
])
def test_russian_quantities(n: int, index: int) -> None:
    for forms in (("гость", "гостя", "гостей"), ("бронь", "брони", "броней"),
                  ("неявка", "неявки", "неявок")):
        assert quantity(n, forms) == f"{n} {forms[index]}"


def test_all_templates_escape_values_and_omit_private_fields() -> None:
    after = BOOKING.model_copy(update={"time": time(19), "count": 7, "phone": "+70000000002"})
    changed = CLOSURE.model_copy(update={"ends_at": datetime(2026, 12, 26, 2)})
    samples = {
        kind: booking_message(VENUE, after if kind == "changed" else BOOKING, kind,
                              changes=booking_changes(BOOKING, after) if kind == "changed" else (),
                              today=DAY)
        for kind in ("created", "changed", "confirmed", "arrived", "no_show", "cancelled",
                     "deleted", "new_again", "reminder")
    }
    samples["digest"] = digest_messages(VENUE, DAY, [BOOKING])[0]
    samples["closure_created"] = closure_message(VENUE, CLOSURE, "closure_created", overlaps=3)
    samples["closure_changed"] = closure_message(VENUE, changed, "closure_changed", before=CLOSURE)
    samples["closure_reopened"] = closure_message(VENUE, CLOSURE, "closure_reopened")
    assert set(samples) == set(TITLES)
    for kind, body in samples.items():
        assert body.startswith(f"<b>{TITLES[kind]}</b>\n\n")
        assert "Ресторан &lt;&amp;&gt;" in body
        assert "+700000000" not in body and "Скрытая заметка" not in body
    assert "Дмитрий &lt;b&gt;&amp;" in samples["created"]
    assert "25 декабря, пятница · <b>18:00</b>" in samples["created"]
    assert "Время: <s>18:00</s> → <b>19:00</b>" in samples["changed"]
    assert "Контактные данные изменены" in samples["changed"]
    assert "Сегодня · <b>18:00</b>" in samples["reminder"]
    assert "Сегодня" not in booking_message(VENUE, BOOKING, "reminder", today=date(2026, 12, 24))
    assert "3 брони" in samples["closure_created"]
    assert "<s>01:00</s> → <b>02:00</b> следующего дня" in samples["closure_changed"]


def test_digest_parts_and_multi_day_closure() -> None:
    entries = [BOOKING.model_copy(update={"name": f"Гость {i:03d} " + "<&>" * 48}) for i in range(60)]
    parts = digest_messages(VENUE, DAY, entries)
    assert len(parts) > 1
    for part in parts:
        assert len(part.encode("utf-16-le")) // 2 <= DIGEST_LIMIT
        assert part.count("<b>") == part.count("</b>")
    combined = "\n".join(map(plain, parts))
    assert all(combined.count(f"Гость {i:03d} ") == 1 for i in range(60))
    assert "На сегодня бронирований нет." in digest_messages(VENUE, DAY, [])[0]
    multi = CLOSURE.model_copy(update={
        "starts_at": datetime(2026, 12, 31), "ends_at": datetime(2027, 1, 3), "all_day": True,
    })
    message = plain(closure_message(VENUE, multi, "closure_created"))
    assert "31 декабря 2026 г." in message and "2 января 2027 г." in message
