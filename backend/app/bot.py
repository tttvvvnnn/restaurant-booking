import asyncio
import os
from datetime import UTC, datetime
from uuid import UUID

from aiogram import Bot, Dispatcher, F
from aiogram.filters import CommandStart
from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    Message,
    WebAppInfo,
)
from sqlalchemy.orm import Session

from app.booking import BookingChange, update_booking
from app.booking_models import Reservation, VenueRecord
from app.db import Staff, engine
from app.staff_profiles import record_profile

dispatcher = Dispatcher()


@dispatcher.message(CommandStart())
async def start(message: Message) -> None:
    if message.chat.type != "private" or message.from_user is None:
        return
    user = message.from_user
    active = await asyncio.to_thread(
        record_profile, user.id, user.first_name, user.last_name, user.username, request_access=True,
    )
    if not active:
        await message.answer("Запрос на доступ принят. Попросите администратора выдать вам роль.")
        return
    keyboard = InlineKeyboardMarkup(
        inline_keyboard=[[
            InlineKeyboardButton(
                text="Открыть бронирования",
                web_app=WebAppInfo(url=os.environ["PUBLIC_URL"]),
            ),
        ]],
    )
    await message.answer("Откройте приложение бронирований.", reply_markup=keyboard)


def confirm_in_chat(actor: int, chat_id: int, booking_id: UUID, schedule: int) -> str:
    with Session(engine) as session, session.begin():
        staff = session.get(Staff, actor)
        if not staff or not staff.active:
            return "Нет доступа"
        booking = session.get(Reservation, booking_id)
        if not booking:
            return "Бронь недоступна"
        venue = session.get(VenueRecord, booking.venue_id, with_for_update=True)
        session.refresh(booking)
        if (not venue or venue.chat_id != chat_id or booking.deleted or
            booking.schedule_version != schedule or booking.starts_at <= datetime.now(UTC)):
            return "Бронь недоступна или была перенесена"
        if booking.status != "new":
            return "Подтверждена" if booking.status == "confirmed" else "Статус уже изменился"
        update_booking(session, venue, booking, actor,
                       BookingChange(version=booking.version, status="confirmed"))
        return "Подтверждена"


@dispatcher.callback_query(F.data.startswith("confirm:"))
async def confirm(callback: CallbackQuery) -> None:
    if not callback.data or not callback.message:
        await callback.answer("Бронь недоступна")
        return
    try:
        _, booking_id, schedule = callback.data.split(":")
        parsed_id, parsed_schedule = UUID(booking_id), int(schedule)
    except ValueError:
        await callback.answer("Бронь недоступна")
        return
    result = await asyncio.to_thread(
        confirm_in_chat, callback.from_user.id, callback.message.chat.id, parsed_id, parsed_schedule,
    )
    await callback.answer(result, show_alert=True)


async def main() -> None:
    async with Bot(os.environ["BOT_TOKEN"]) as bot:
        await dispatcher.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
