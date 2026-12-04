import { expect, test, vi } from 'vitest'
import { loadVenues } from './api'

test('exchanges Telegram data for a session, then loads venues', async () => {
  const data = { role: 'waiter', venues: [{ id: 'restaurant', name: 'Ресторан' }] }
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json(data))
  await expect(loadVenues('telegram-data', request)).resolves.toEqual(data)
  expect(request.mock.calls[1]).toEqual(['/api/v1/auth/telegram', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"init_data":"telegram-data"}',
  }])
})

test('does not attempt login outside Telegram', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }))
  await expect(loadVenues('', request)).rejects.toThrow('Откройте приложение из Telegram-бота.')
  expect(request).toHaveBeenCalledTimes(1)
})
