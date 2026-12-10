from collections import Counter
from collections.abc import Sequence
from datetime import date as Date
from datetime import datetime, timedelta
from datetime import time as Time
from html import escape, unescape
from typing import Protocol

MONTHS = (
    "января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа",
    "сентября", "октября", "ноября", "декабря",
)
WEEKDAYS = ("понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье")
TITLES = {
    "created": "🟢 Новая бронь",
    "changed": "🔵 Бронь изменена",
    "confirmed": "✅ Бронь подтверждена",
    "arrived": "🟢 Гости пришли",
    "no_show": "🟡 Гости не пришли",
    "cancelled": "🔴 Бронь отменена",
    "deleted": "🗑 Бронь удалена",
    "new_again": "🟡 Бронь снова ожидает подтверждения",
    "reminder": "🔔 Напоминание о брони",
    "digest": "📋 Бронирования на сегодня",
    "closure_created": "🟠 Бронирование закрыто",
    "closure_changed": "🔵 Мероприятие изменено",
    "closure_reopened": "🟢 Бронирование открыто",
}
BOOKING_FIELDS = ("date", "time", "name", "count", "phone")
CLOSURE_FIELDS = ("title", "starts_at", "ends_at", "all_day")
TRANSITIONS = {
    "new": "new_again", "confirmed": "confirmed", "arrived": "arrived",
    "no_show": "no_show", "cancelled": "cancelled",
}
DIGEST_LIMIT = 4096


class BookingView(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def date(self) -> Date: ...
    @property
    def time(self) -> Time: ...
    @property
    def count(self) -> int: ...
    @property
    def status(self) -> str: ...
    @property
    def phone(self) -> str: ...


class ClosureView(Protocol):
    @property
    def title(self) -> str: ...
    @property
    def starts_at(self) -> datetime: ...
    @property
    def ends_at(self) -> datetime: ...
    @property
    def all_day(self) -> bool: ...


def quantity(n: int, forms: tuple[str, str, str]) -> str:
    last = n % 10
    index = 2 if 11 <= n % 100 <= 14 else 0 if last == 1 else 1 if 2 <= last <= 4 else 2
    return f"{n} {forms[index]}"


def guests(n: int) -> str:
    return quantity(n, ("гость", "гостя", "гостей"))


def bookings(n: int) -> str:
    return quantity(n, ("бронь", "брони", "броней"))


def safe(value: str) -> str:
    return escape(" ".join(value.split()), quote=False)


def day_label(day: Date, *, weekday: bool = True, year: bool = False) -> str:
    label = f"{day.day} {MONTHS[day.month - 1]}"
    if year:
        label += f" {day.year} г."
    return f"{label}, {WEEKDAYS[day.weekday()]}" if weekday else label


def heading(kind: str) -> str:
    return f"<b>{TITLES[kind]}</b>"


def diff(label: str, old: str, new: str) -> str:
    return f"{label}: <s>{safe(old)}</s> → <b>{safe(new)}</b>"


def booking_changes(before: BookingView, entry: BookingView) -> list[str]:
    lines = []
    if before.date != entry.date:
        years = before.date.year != entry.date.year
        lines.append(diff("Дата", day_label(before.date, year=years), day_label(entry.date, year=years)))
    if before.time != entry.time:
        lines.append(diff("Время", f"{before.time:%H:%M}", f"{entry.time:%H:%M}"))
    if before.count != entry.count:
        lines.append(diff("Гостей", str(before.count), str(entry.count)))
    if before.name != entry.name:
        lines.append(diff("Имя гостя", before.name, entry.name))
    if before.phone != entry.phone:
        lines.append("Контактные данные изменены")
    return lines


def booking_message(
    venue: str, entry: BookingView, kind: str, *, changes: Sequence[str] = (), today: Date | None = None,
) -> str:
    day = "Сегодня" if kind == "reminder" and today == entry.date else day_label(entry.date)
    if kind == "changed":
        blocks = [heading(kind), safe(venue), day, safe(entry.name), "\n".join(changes)]
    else:
        blocks = [
            heading(kind), safe(venue), f"{day} · <b>{entry.time:%H:%M}</b>",
            f"{safe(entry.name)} · {guests(entry.count)}",
        ]
        if kind == "reminder":
            blocks.append("Статус: " + ("не подтверждена" if entry.status == "new" else "подтверждена"))
        if changes:
            blocks.append("\n".join(changes))
    return "\n\n".join(blocks)


def plain(text: str) -> str:
    for tag in ("<b>", "</b>", "<s>", "</s>"):
        text = text.replace(tag, "")
    return unescape(text)


def digest_messages(venue: str, day: Date, entries: Sequence[BookingView]) -> list[str]:
    head = f"{heading('digest')}\n\n{safe(venue)} · {day_label(day, weekday=False)}\n\n"
    if not entries:
        return [head + "На сегодня бронирований нет."]
    head += f"<b>Всего: {bookings(len(entries))} · {guests(sum(b.count for b in entries))}</b>\n\n"
    counts = Counter(entry.status for entry in entries)
    footer = f"Подтверждено: {counts['confirmed']}\nОжидают подтверждения: {counts['new']}"
    if counts["arrived"]:
        footer += f"\nГости пришли: {counts['arrived']}"
    result = []
    chunk = head
    for entry in entries:
        row = f"<b>{entry.time:%H:%M}</b> — {safe(entry.name)} · {guests(entry.count)}\n"
        # Reserve room for the footer and count UTF-16 units conservatively before HTML parsing.
        if len((chunk + row + "\n" + footer).encode("utf-16-le")) // 2 > DIGEST_LIMIT:
            result.append(chunk.rstrip())
            chunk = head
        chunk += row
    result.append(chunk + "\n" + footer)
    return result


def closure_period(entry: ClosureView) -> str:
    start, end = entry.starts_at, entry.ends_at
    if entry.all_day:
        last = end.date() - timedelta(days=1)
        if last == start.date():
            return "Весь день"
        years = last.year != start.year
        return f"С {day_label(start.date(), year=years)} по {day_label(last, year=years)} включительно"
    if end.date() == start.date():
        return f"С <b>{start:%H:%M}</b> до <b>{end:%H:%M}</b>"
    if end.date() == start.date() + timedelta(days=1) and end.year == start.year:
        return f"С <b>{start:%H:%M}</b> до <b>{end:%H:%M}</b> следующего дня"
    years = start.year != end.year
    return (f"С {day_label(start.date(), year=years)} · <b>{start:%H:%M}</b>"
            f" до {day_label(end.date(), year=years)} · <b>{end:%H:%M}</b>")


def closure_message(
    venue: str, entry: ClosureView, kind: str, *, before: ClosureView | None = None, overlaps: int = 0,
) -> str:
    start, end = entry.starts_at, entry.ends_at
    blocks = [
        heading(kind), safe(venue), f"<b>{safe(entry.title)}</b>",
        day_label(start.date(), year=start.year != end.year),
    ]
    if kind == "closure_created":
        blocks += [closure_period(entry), "Приём новых броней на этот период недоступен."]
        if overlaps:
            blocks.append(f"⚠️ В закрытом интервале: {bookings(overlaps)}.")
    elif kind == "closure_reopened":
        blocks += [closure_period(entry), "Ограничение на бронирование снято. Приём новых броней возобновлён."]
    elif before:
        if before.title != entry.title:
            blocks.append(diff("Название", before.title, entry.title))
        if before.all_day != entry.all_day:
            blocks.append(diff("Период", plain(closure_period(before)), plain(closure_period(entry))))
        else:
            for label, old, new in (("Начало", before.starts_at, start), ("Окончание", before.ends_at, end)):
                if old == new:
                    continue
                if old.date() == new.date() and not entry.all_day:
                    suffix = " следующего дня" if new.date() == start.date() + timedelta(days=1) else ""
                    blocks.append(diff(label, f"{old:%H:%M}", f"{new:%H:%M}") + suffix)
                else:
                    years = old.year != new.year or start.year != end.year
                    old_label, new_label = day_label(old.date(), year=years), day_label(new.date(), year=years)
                    if not entry.all_day:
                        old_label, new_label = f"{old_label} · {old:%H:%M}", f"{new_label} · {new:%H:%M}"
                    blocks.append(diff(label, old_label, new_label))
    return "\n\n".join(blocks)
