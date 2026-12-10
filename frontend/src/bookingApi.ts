import type { components } from './api-schema'

type Models = components['schemas']
export type Booking = Models['BookingEntry']
export type Fields = Models['BookingFields']
export type Status = Booking['status']
export type DayLoad = Models['DayLoad']
export type Guest = Models['GuestHistory']
export type History = Models['HistoryEntry']
export type Settings = Models['Settings']
export type Staff = Models['Person']
export type Closure = Models['ClosureEntry']
export type ClosureFields = Models['ClosureFields']
export type ClosureConflict = Models['ClosureConflict']

export class BookingApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message)
  }
}

export class BookingCreationReplayError extends BookingApiError {
  constructor(readonly detail: Models['CreationReplayDetail']) {
    super(detail.message, 409, 'creation_replay_conflict')
  }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api/v1' + path, {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const code = response.headers.get('X-Booking-Error')
    if (response.status === 409 && code === 'creation_replay_conflict' &&
      typeof data?.detail?.message === 'string' && data.detail.original) {
      throw new BookingCreationReplayError(data.detail)
    }
    const message = response.status === 401 ? 'Сеанс истёк. Откройте приложение заново из бота.'
      : typeof data?.detail === 'string' ? data.detail : 'Не удалось выполнить действие.'
    throw new BookingApiError(message, response.status, code)
  }
  return response.status === 204 ? undefined as T : response.json()
}

export function venueApi(id: string) {
  const base = '/venues/' + encodeURIComponent(id)
  return {
    calendar: (month: string) => call<DayLoad[]>(base + '/calendar?month=' + month),
    day: (date: string) => call<Booking[]>(base + '/reservations?date=' + date),
    slots: (date: string) => call<string[]>(base + '/slots?date=' + date),
    search: (phone: string) => call<Booking[]>(base + '/reservations/search', 'POST', { phone } satisfies Models['Contact']),
    guest: (phone: string) => call<Guest>(base + '/guests/lookup', 'POST', { phone } satisfies Models['Contact']),
    booking: (id: string) => call<Booking>(base + '/reservations/' + id),
    history: (id: string) => call<History[]>(base + '/reservations/' + id + '/history'),
    create: (id: string, fields: Fields) => call<Booking>(
      base + '/reservations', 'POST', { ...fields, id } satisfies Models['NewBooking'],
    ),
    update: (booking: Booking, change: { fields?: Fields; status?: Status }) => call<Booking>(
      base + '/reservations/' + booking.id, 'PATCH', { version: booking.version, ...change } satisfies Models['BookingChange'],
    ),
    remove: (booking: Booking) => call<void>(
      base + '/reservations/' + booking.id + '?version=' + booking.version, 'DELETE',
    ),
    settings: () => call<Settings>(base + '/settings'),
    saveSettings: (settings: Settings) => call<Settings>(base + '/settings', 'PATCH', settings),
    closures: (month: string) => call<Closure[]>(base + '/closures?month=' + month),
    previewClosure: (fields: ClosureFields) => call<ClosureConflict[]>(base + '/closures/preview', 'POST', fields),
    saveClosure: (fields: ClosureFields, acknowledged: string[], item?: Closure) => {
      const request = { ...fields, acknowledged } satisfies Models['ConfirmClosure']
      return item
        ? call<Closure>(base + '/closures/' + item.id, 'PATCH',
          { ...request, version: item.version } satisfies Models['ChangeClosure'])
        : call<Closure>(base + '/closures', 'POST', request)
    },
    reopen: (item: Closure) => call<void>(base + '/closures/' + item.id + '?version=' + item.version, 'DELETE'),
    closureHistory: (id: string) => call<History[]>(base + '/closures/' + id + '/history'),
  }
}

export const staffApi = {
  list: () => call<Staff[]>('/staff'),
  grant: (id: string, role: Staff['role']) => call<void>('/staff/' + id, 'PUT', { role }),
  revoke: (id: string) => call<void>('/staff/' + id, 'DELETE'),
}
