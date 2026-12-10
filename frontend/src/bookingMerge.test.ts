import { describe, expect, it } from 'vitest'
import { mergeFields } from './bookingMerge'

const base = { date: '2032-12-03', time: '18:30', count: 4, name: 'Тест', comment: '', phone: '+70000000001' }
describe('booking review', () => {
  it('keeps the name selected from the database with its phone when the remote phone changes', () => {
    const local = { ...base, name: 'Имя из базы' }
    const remote = { ...base, phone: '+70000000002', count: 7 }
    expect(mergeFields(base, local, remote, {}, true)).toMatchObject({
      ready: false, changes: expect.arrayContaining([{ key: 'contact', mine: true, theirs: true, conflict: true }]),
    })
    expect(mergeFields(base, local, remote, { contact: 'local' }, true))
      .toMatchObject({ ready: true, merged: { ...local, count: 7 }, automaticName: true })
    expect(mergeFields(base, local, remote, { contact: 'remote' }, true))
      .toMatchObject({ ready: true, merged: remote, automaticName: false })
    expect(mergeFields(base, local, remote)).toMatchObject({ ready: true, merged: { ...remote, name: local.name } })
    const newer = { ...remote, phone: '+70000000003' }
    expect(mergeFields(remote, { ...local, count: 7 }, newer, {}, true).ready).toBe(false)
  })
  it('combines independent edits and keeps equal concurrent edits', () => {
    const local = { ...base, count: 7, comment: 'Стол у окна' }
    const remote = { ...base, count: 7, name: 'Тест 2' }
    expect(mergeFields(base, local, remote)).toMatchObject({ ready: true, merged: { ...local, name: remote.name } })
  })
  it('requires every conflicting choice, retaining unrelated edits', () => {
    const local = { ...base, count: 6, comment: 'Окно', name: 'Тест 2' }
    const remote = { ...base, count: 7, comment: 'Зал' }
    expect(mergeFields(base, local, remote, { count: 'local' }).ready).toBe(false)
    expect(mergeFields(base, local, remote, { count: 'remote', comment: 'local' }))
      .toMatchObject({ ready: true, merged: { ...local, count: 7 } })
  })
  it('compares server-equivalent field representations', () => {
    const local = { ...base, time: '18:30:00', phone: '8 (000) 000-00-01', name: ' Тест ', comment: ' ' }
    expect(mergeFields(base, local, base).changes).toEqual([])
    expect(mergeFields(base, { ...local, phone: '0000000001' }, base).changes).toEqual([])
  })
  it('treats a visit as one date-time choice across midnight', () => {
    const local = { ...base, date: '2032-12-04' }, remote = { ...base, time: '00:30' }
    expect(mergeFields(base, local, remote).ready).toBe(false)
    expect(mergeFields(base, local, remote, { schedule: 'remote' }).merged).toEqual(remote)
    expect(mergeFields(base, local, remote, { schedule: 'local' }).merged).toEqual(local)
  })
})
