import type { components } from './api-schema'
import { actionError, networkError } from './apiErrors'

export type Venue = components['schemas']['Venue']
export type VenueList = components['schemas']['VenueList']

export async function checkVenueAccess(signal: AbortSignal): Promise<
  { access: 'active'; data: VenueList } | { access: 'expired' | 'revoked' }
> {
  const response = await fetch('/api/v1/venues', { cache: 'no-store', signal })
  if (response.status === 401) return { access: 'expired' }
  if (response.status === 403) return { access: 'revoked' }
  if (!response.ok) throw new Error(actionError)
  const data = await response.json() as VenueList
  if (!Array.isArray(data.venues) || (data.role !== 'admin' && data.role !== 'waiter')) {
    throw new Error(actionError)
  }
  return { access: 'active', data }
}

export async function loadVenues(
  initData: string,
  request: typeof fetch = fetch,
): Promise<VenueList> {
  const send: typeof fetch = async (...args) => {
    try { return await request(...args) }
    catch { throw new Error(networkError) }
  }
  let response = await send('/api/v1/venues')
  if (response.status === 401 && initData) {
    const login = await send('/api/v1/auth/telegram', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ init_data: initData }),
    })
    if (login.status === 403) throw new Error('Попросите администратора выдать вам доступ.')
    if (login.status === 401) throw new Error('Закройте приложение и откройте его заново из бота.')
    if (!login.ok) throw new Error('Вход через Telegram временно недоступен.')
    response = await send('/api/v1/venues')
  }
  if (response.status === 401) throw new Error('Откройте приложение из Telegram-бота.')
  if (response.status === 403) throw new Error('Попросите администратора выдать вам доступ.')
  if (!response.ok) throw new Error('Не удалось загрузить заведения. Попробуйте ещё раз.')
  try { return await response.json() as VenueList }
  catch { throw new Error(actionError) }
}
