import { afterEach, describe, expect, it, vi } from 'vitest'
import { protectedBookingCall } from './bookingApi'

afterEach(() => vi.unstubAllGlobals())

describe('protected booking requests', () => {
  it.each([401, 403])('reports HTTP %s immediately and stops later requests from the same session', async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status }))
    vi.stubGlobal('fetch', fetch)
    const session = new AbortController()
    const denied = vi.fn(() => session.abort())
    const call = protectedBookingCall(session.signal, denied)

    await expect(call('/staff')).rejects.toMatchObject({ status })
    expect(denied).toHaveBeenCalledExactlyOnceWith(status)
    await expect(call('/venues/restaurant/reservations')).rejects.toMatchObject({ status: 0 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('discards a successful response whose body arrives after access has ended', async () => {
    const session = new AbortController()
    const denied = vi.fn(() => session.abort())
    let deliver: (data: unknown) => void = () => {}
    let started: () => void = () => {}
    const reading = new Promise<void>(resolve => { started = resolve })
    const json = vi.fn(() => {
      started()
      return new Promise(resolve => { deliver = resolve })
    })
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json })
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    const call = protectedBookingCall(session.signal, denied)
    const pending = call('/venues/restaurant/reservations', 'GET', undefined, new AbortController().signal)
    const rejected = expect(pending).rejects.toMatchObject({ status: 0 })
    await reading
    await expect(call('/venues/restaurant/history')).rejects.toMatchObject({ status: 403 })
    deliver([{ comment: 'Синтетические данные' }])

    await rejected
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  })
})
