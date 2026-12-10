import type { Fields } from './bookingApi'
import { normalizeBookingPhone } from './bookingPhone'

export const labels = {
  schedule: 'Дата и время', name: 'Имя гостя', phone: 'Телефон', contact: 'Телефон и имя гостя',
  count: 'Количество гостей', comment: 'Комментарий',
}
export type Field = keyof typeof labels
export type Choices = Partial<Record<Field, 'local' | 'remote'>>
const keys = ['schedule', 'name', 'phone', 'count', 'comment'] as const

export function editFields(f: Fields): Fields {
  return { date: f.date, time: f.time.slice(0, 5), name: f.name, phone: f.phone, count: f.count, comment: f.comment ?? '' }
}

export function display(f: Fields, key: Field) {
  if (key === 'schedule') return f.date.split('-').reverse().join('.') + ' · ' + f.time.slice(0, 5)
  if (key === 'contact') return f.phone + ' · ' + f.name
  return String(f[key] ?? '').trim()
}

function comparable(f: Fields, key: Field) {
  if (key !== 'phone') return display(f, key)
  return normalizeBookingPhone(f.phone) ?? f.phone.trim()
}

export function mergeFields(base: Fields, local: Fields, remote: Fields, choices: Choices = {}, automaticName = false) {
  const merged = editFields(remote)
  const contactConflict = automaticName && comparable(local, 'phone') !== comparable(remote, 'phone') &&
    (comparable(base, 'phone') !== comparable(remote, 'phone') ||
      comparable(base, 'name') !== comparable(remote, 'name'))
  const changes: { key: Field; mine: boolean; theirs: boolean; conflict: boolean }[] = keys.flatMap(key => {
    if (contactConflict && (key === 'name' || key === 'phone')) return []
    const b = comparable(base, key), l = comparable(local, key), r = comparable(remote, key)
    const mine = l !== b, theirs = r !== b
    const conflict = mine && theirs && l !== r
    if (mine && (!theirs || (conflict && choices[key] === 'local'))) {
      if (key === 'schedule') Object.assign(merged, { date: local.date, time: local.time.slice(0, 5) })
      else Object.assign(merged, { [key]: local[key] })
    }
    return mine || theirs ? [{ key, mine, theirs, conflict }] : []
  })
  if (contactConflict) {
    changes.unshift({ key: 'contact', mine: true, theirs: true, conflict: true })
    if (choices.contact === 'local') Object.assign(merged, { phone: local.phone, name: local.name })
  }
  const tookRemoteName = changes.some(c => c.key === 'name' && c.theirs && choices.name !== 'local')
  return {
    merged, changes, ready: changes.every(c => !c.conflict || choices[c.key] !== undefined),
    automaticName: automaticName && (contactConflict ? choices.contact === 'local' : !tookRemoteName),
  }
}
