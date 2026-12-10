import { describe, expect, it, vi } from 'vitest'
import { actionError, describeApiError, networkError } from './apiErrors'
import { venueApi } from './bookingApi'
import { bookingDateLabel, bookingHistoryDate } from './bookingDates'

describe('booking error messages', () => {
  it('maps FastAPI paths without rendering technical messages', () => {
    expect(describeApiError(422, [
      { loc: ['body', 'fields', 'phone'], msg: 'bad input' },
      { loc: ['body', 'count'], msg: 'out of range' },
      { loc: ['body', 'hours', 0, 'opens'], msg: 'time_invalid' },
    ])).toEqual({ message: actionError, fields: {
      phone: 'Введите полный номер телефона.',
      count: 'Укажите количество гостей от 1 до 999.',
      'hours.0.opens': 'Укажите время открытия.',
    } })
    expect(describeApiError(409, 'Бронирование закрыто на это время. Выберите другое время.').fields.time)
      .toBe('Это время недоступно для бронирования. Выберите другое.')
  })

  it('localizes network, authorization and service errors and preserves conflict codes', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError('internal network error'))
      .mockResolvedValueOnce(Response.json({ detail: 'internal 401' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ detail: 'internal 403' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ detail: 'internal 503' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ detail: 'Бронь уже изменилась. Откройте её заново' },
        { status: 409, headers: { 'X-Booking-Error': 'version_conflict' } }))
      .mockResolvedValueOnce(Response.json({ detail: 'Настройки были изменены' },
        { status: 409, headers: { 'X-Booking-Error': 'settings_version_conflict' } }))
      .mockResolvedValueOnce(Response.json({ detail: { message: 'Бронь уже создана', original: { id: 'test' } } },
        { status: 409, headers: { 'X-Booking-Error': 'creation_replay_conflict' } }))
    vi.stubGlobal('fetch', fetch)
    const api = venueApi('restaurant')
    try {
      await expect(api.day('2026-12-10')).rejects.toMatchObject({ status: 0, message: networkError })
      await expect(api.settings()).rejects.toMatchObject({ status: 401, message: 'Сеанс истёк. Откройте приложение заново из бота.' })
      await expect(api.settings()).rejects.toMatchObject({ status: 403, message: 'У вас нет доступа к этому действию.' })
      await expect(api.settings()).rejects.toMatchObject({ status: 503, message: 'Сервис временно недоступен. Попробуйте позже.' })
      await expect(api.settings()).rejects.toMatchObject({ code: 'version_conflict' })
      await expect(api.settings()).rejects.toMatchObject({ code: 'settings_version_conflict' })
      await expect(api.settings()).rejects.toMatchObject({ code: 'creation_replay_conflict', detail: { original: { id: 'test' } } })
    } finally { vi.unstubAllGlobals() }
  })
})

it('keeps the calendar day and distinguishes years in dates and history', () => {
  expect(bookingDateLabel('2025-12-25', true)).toBe('25 декабря 2025')
  expect(bookingDateLabel('2026-12-25', true)).toBe('25 декабря 2026')
  expect(bookingHistoryDate('2026-12-24T21:15:00Z')).toBe('25 декабря 2026 · 00:15')
})
