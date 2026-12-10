import { describe, expect, it } from 'vitest'
import type { Settings } from './bookingApi'
import { defaultBookingNotifications, mergeSettings } from './settingsMerge'

const base: Settings = {
  version: 1, hours: Array.from({ length: 7 }, () => ({ opens: '12:00', closes: '23:00' })),
  step: 15, chat_id: null, digest_at: '10:00', reminder_minutes: 30,
}
const friday = { opens: '12:00', closes: '01:00' }
const monday = { opens: '13:00', closes: '23:00' }
const withHours = (index: number, interval: Settings['hours'][number]) =>
  base.hours.map((day, i) => i === index ? interval : day)

describe('settings review', () => {
  it('combines different days, reminder and digest independently based on the remote version', () => {
    const local = { ...base, hours: withHours(4, friday), reminder_minutes: 60 }
    const remote = { ...base, version: 2, hours: withHours(0, monday), digest_at: '11:00' }
    const result = mergeSettings(base, local, remote)
    expect(result).toMatchObject({ ready: true, merged: { version: 2, digest_at: '11:00', reminder_minutes: 60 } })
    expect(result.merged.hours[0]).toEqual(monday)
    expect(result.merged.hours[4]).toEqual(friday)
  })
  it('requires a choice for the entire interval and every other conflicting setting', () => {
    const local = { ...base, hours: withHours(4, friday), step: 20 }
    const remote = { ...base, hours: withHours(4, monday), step: 25, version: 2 }
    expect(mergeSettings(base, local, remote, { 'hours-4': 'local' }).ready).toBe(false)
    const result = mergeSettings(base, local, remote, { 'hours-4': 'local', step: 'remote' })
    expect(result).toMatchObject({ ready: true, merged: { step: 25 } })
    expect(result.merged.hours[4]).toEqual(friday)
  })
  it('combines notification switches separately and accepts equal concurrent changes', () => {
    const local = { ...base, step: 25, booking_notifications: { ...defaultBookingNotifications, confirmed: true, digest: false } }
    const remote = { ...base, step: 25, version: 2, booking_notifications: { ...defaultBookingNotifications, closure_created: false, no_show: true } }
    const result = mergeSettings(base, local, remote)
    expect(result).toMatchObject({ ready: true, merged: { step: 25, booking_notifications: {
      confirmed: true, digest: false, closure_created: false, no_show: true, reminder: true, new_again: false,
    } } })
  })
})
