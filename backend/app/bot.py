import asyncio
import os
from datetime import UTC, datetime
from uuid import UUID

from aiogram import Bot, Dispatcher, F
from aiogram.filters import CommandStart
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from aiogram.types import WebAppInfo
from sqlalchemy.orm import Session

from app.booking import BookingChange, update_booking
from app.booking_models import Reservation, VenueRecord
from app.db import Staff, engine

dispatcher = Dispatcher()


def active_staff(telegram_id: int) -> bool:
    with Session(engine) as session:
        staff = session.get(Staff, telegram_id)
        return bool(staff and staff.active)

@dispatcher.message(CommandStart())
async def start(message: Message) -> None:
    if message.chat.type != "private" or message.from_user is None:
        return
    if not await asyncio.to_thread(active_staff, message.from_user.id):
        await message.answer(f"Нет доступа. Ваш Telegram ID: {message.from_user.id}")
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
