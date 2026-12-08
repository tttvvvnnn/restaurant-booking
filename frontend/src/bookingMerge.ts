import type { Fields } from './bookingApi'

export const labels = {
  schedule: 'Дата и время', name: 'ФИО', phone: 'Телефон', count: 'Количество гостей', comment: 'Комментарий',
}
export type Field = keyof typeof labels
export type Choices = Partial<Record<Field, 'local' | 'remote'>>
const keys = Object.keys(labels) as Field[]

export function editFields(f: Fields): Fields {
  return { date: f.date, time: f.time.slice(0, 5), name: f.name, phone: f.phone, count: f.count, comment: f.comment ?? '' }
}

export function display(f: Fields, key: Field) {
  if (key === 'schedule') return f.date.split('-').reverse().join('.') + ' · ' + f.time.slice(0, 5)
  return String(f[key] ?? '').trim()
}

function comparable(f: Fields, key: Field) {
  if (key !== 'phone') return display(f, key)
  const digits = f.phone.replace(/\D/g, '')
  if (digits.length === 10) return '7' + digits
  return digits.replace(/^8(?=\d{10}$)/, '7')
}

export function mergeFields(base: Fields, local: Fields, remote: Fields, choices: Choices = {}) {
  const merged = editFields(remote)
  const changes = keys.map(key => {
    const b = comparable(base, key), l = comparable(local, key), r = comparable(remote, key)
    const mine = l !== b, theirs = r !== b
    const conflict = mine && theirs && l !== r
    if (mine && (!theirs || (conflict && choices[key] === 'local'))) {
      if (key === 'schedule') Object.assign(merged, { date: local.date, time: local.time.slice(0, 5) })
      else Object.assign(merged, { [key]: local[key] })
    }
    return { key, mine, theirs, conflict }
  }).filter(c => c.mine || c.theirs)
  return { merged, changes, ready: changes.every(c => !c.conflict || choices[c.key] !== undefined) }
}
