import type { components } from './api-schema'
import { actionError, describeApiError, networkError } from './apiErrors'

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
  constructor(message: string, readonly status: number, readonly code: string | null,
    readonly fields: Record<string, string> = {}) {
    super(message)
  }
}

export class BookingCreationReplayError extends BookingApiError {
  constructor(readonly detail: Models['CreationReplayDetail']) {
    super(detail.message, 409, 'creation_replay_conflict')
  }
}

async function call<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response
  try {
    response = await fetch('/api/v1' + path, {
      method, signal,
      cache: 'no-store',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new BookingApiError(networkError, 0, null)
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const code = response.headers.get('X-Booking-Error')
    if (response.status === 409 && code === 'creation_replay_conflict' &&
      typeof data?.detail?.message === 'string' && data.detail.original) {
      throw new BookingCreationReplayError(data.detail)
    }
    const { message, fields } = describeApiError(response.status, data?.detail)
    throw new BookingApiError(message, response.status, code, fields)
  }
  if (response.status === 204) return undefined as T
  try { return await response.json() as T }
  catch { throw new BookingApiError(actionError, response.status, null) }
}

export function venueApi(id: string) {
  const base = '/venues/' + encodeURIComponent(id)
  return {
    calendar: (month: string, signal?: AbortSignal) => call<DayLoad[]>(base + '/calendar?month=' + month, 'GET', undefined, signal),
    day: (date: string, signal?: AbortSignal) => call<Booking[]>(base + '/reservations?date=' + date, 'GET', undefined, signal),
    slots: (date: string) => call<string[]>(base + '/slots?date=' + date),
    search: (phone: string, signal?: AbortSignal) => call<Booking[]>(base + '/reservations/search', 'POST', { phone } satisfies Models['Contact'], signal),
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
    closures: (month: string, signal?: AbortSignal) => call<Closure[]>(base + '/closures?month=' + month, 'GET', undefined, signal),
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
