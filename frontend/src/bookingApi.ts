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
export type WebsiteRequestSummary = Models['WebsiteRequestSummary']
export type WebsiteRequestPage = Models['WebsiteRequestPage']
export type WebsiteRequestChange = Models['RequestEdit'] | Models['RequestUnreachable'] |
  Models['RequestReject'] | Models['RequestRestore']
export type WebsiteRequestDetail = Models['WebsiteRequestDetail']

export class BookingApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null,
    readonly fields: Record<string, string> = {}, readonly details?: unknown) {
    super(message)
  }
}

export class BookingCreationReplayError extends BookingApiError {
  constructor(readonly detail: Models['CreationReplayDetail']) {
    super(detail.message, 409, 'creation_replay_conflict')
  }
}

type Denial = (status: 401 | 403) => void
export type BookingCall = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal,
  headers?: Record<string, string>) => Promise<T>

async function call<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal,
  extraHeaders?: Record<string, string>, denied?: Denial, csrf?: string): Promise<T> {
  const checkActive = () => {
    if (signal?.aborted) throw new BookingApiError(networkError, 0, null)
  }
  checkActive()
  const binary = body instanceof Blob
  let response: Response
  try {
    response = await fetch('/api/v1' + path, {
      method, signal,
      cache: 'no-store',
      headers: {
        ...extraHeaders,
        ...(body !== undefined ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}),
        ...(csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method) ? { 'X-Booking-CSRF': csrf } : {}),
      },
      body: body === undefined ? undefined : binary ? body : JSON.stringify(body),
    })
  } catch {
    throw new BookingApiError(networkError, 0, null)
  }
  checkActive()
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      denied?.(response.status)
      throw new BookingApiError(describeApiError(response.status, undefined).message, response.status, null)
    }
    const data = await response.json().catch(() => null)
    checkActive()
    const code = response.headers.get('X-Booking-Error')
    if (response.status === 409 && code === 'creation_replay_conflict' &&
      typeof data?.detail?.message === 'string' && data.detail.original) {
      throw new BookingCreationReplayError(data.detail)
    }
    const { message, fields } = describeApiError(response.status, data?.detail)
    throw new BookingApiError(message, response.status, code, fields, data?.detail)
  }
  if (response.status === 204) return undefined as T
  const data = await response.json().catch(() => {
    throw new BookingApiError(actionError, response.status, null)
  }) as T
  checkActive()
  return data
}

export function protectedBookingCall(session: AbortSignal, denied: Denial, csrf?: string): BookingCall {
  return async <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal,
    headers?: Record<string, string>) => {
    if (!signal) return call<T>(path, method, body, session, headers, denied, csrf)
    const request = new AbortController()
    const abort = () => request.abort()
    if (session.aborted || signal.aborted) abort()
    session.addEventListener('abort', abort)
    signal.addEventListener('abort', abort)
    try { return await call<T>(path, method, body, request.signal, headers, denied, csrf) }
    finally {
      session.removeEventListener('abort', abort)
      signal.removeEventListener('abort', abort)
    }
  }
}

export function venueApi(id: string, request: BookingCall = call) {
  const base = '/venues/' + encodeURIComponent(id)
  return {
    calendar: (month: string, signal?: AbortSignal) => request<DayLoad[]>(base + '/calendar?month=' + month, 'GET', undefined, signal),
    day: (date: string, signal?: AbortSignal) => request<Booking[]>(base + '/reservations?date=' + date, 'GET', undefined, signal),
    slots: (date: string) => request<string[]>(base + '/slots?date=' + date),
    search: (phone: string, signal?: AbortSignal) => request<Booking[]>(base + '/reservations/search', 'POST', { phone } satisfies Models['Contact'], signal),
    guest: (phone: string) => request<Guest>(base + '/guests/lookup', 'POST', { phone } satisfies Models['Contact']),
    booking: (id: string) => request<Booking>(base + '/reservations/' + id),
    history: (id: string) => request<History[]>(base + '/reservations/' + id + '/history'),
    create: (id: string, fields: Fields) => request<Booking>(
      base + '/reservations', 'POST', { ...fields, id } satisfies Models['NewBooking'],
    ),
    update: (booking: Booking, change: { fields?: Fields; status?: Status }) => request<Booking>(
      base + '/reservations/' + booking.id, 'PATCH', { version: booking.version, ...change } satisfies Models['BookingChange'],
    ),
    remove: (booking: Booking) => request<void>(
      base + '/reservations/' + booking.id + '?version=' + booking.version, 'DELETE',
    ),
    websiteRequests: (limit: number, offset: number, group: 'active' | 'history',
      status: WebsiteRequestSummary['status'] | '', signal?: AbortSignal) => request<WebsiteRequestPage>(
      `${base}/website-requests?limit=${limit}&offset=${offset}&group=${group}${status ? '&status=' + status : ''}`,
      'GET', undefined, signal,
    ),
    websiteRequest: (id: string, signal?: AbortSignal) => request<WebsiteRequestDetail>(
      base + '/website-requests/' + encodeURIComponent(id), 'GET', undefined, signal,
    ),
    changeWebsiteRequest: (id: string, change: WebsiteRequestChange, signal?: AbortSignal) =>
      request<WebsiteRequestDetail>(base + '/website-requests/' + encodeURIComponent(id), 'PATCH', change, signal),
    confirmWebsiteRequest: (id: string, version: number, signal?: AbortSignal) => request<Booking>(
      base + '/website-requests/' + encodeURIComponent(id) + '/confirm', 'POST', { version }, signal,
    ),
    settings: () => request<Settings>(base + '/settings'),
    saveSettings: (settings: Settings) => request<Settings>(base + '/settings', 'PATCH', settings),
    closures: (month: string, signal?: AbortSignal) => request<Closure[]>(base + '/closures?month=' + month, 'GET', undefined, signal),
    previewClosure: (fields: ClosureFields) => request<ClosureConflict[]>(base + '/closures/preview', 'POST', fields),
    saveClosure: (fields: ClosureFields, acknowledged: string[], item?: Closure) => {
      const payload = { ...fields, acknowledged } satisfies Models['ConfirmClosure']
      return item
        ? request<Closure>(base + '/closures/' + item.id, 'PATCH',
          { ...payload, version: item.version } satisfies Models['ChangeClosure'])
        : request<Closure>(base + '/closures', 'POST', payload)
    },
    reopen: (item: Closure) => request<void>(base + '/closures/' + item.id + '?version=' + item.version, 'DELETE'),
    closureHistory: (id: string) => request<History[]>(base + '/closures/' + id + '/history'),
  }
}

export const staffApi = (request: BookingCall) => ({
  list: () => request<Staff[]>('/staff'),
  grant: (id: string, role: Staff['role']) => request<void>('/staff/' + id, 'PUT', { role }),
  revoke: (id: string) => request<void>('/staff/' + id, 'DELETE'),
})
