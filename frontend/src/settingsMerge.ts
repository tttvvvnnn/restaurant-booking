import type { Settings } from './bookingApi'

export const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
export const bookingEvents = [
  ['created', 'Новая бронь'],
  ['status_changed', 'Смена статуса'],
  ['cancelled', 'Отмена брони'],
  ['arrived', 'Гости пришли'],
] as const
export const defaultBookingNotifications = { created: false, status_changed: false, cancelled: false, arrived: false }

export type Side = 'local' | 'remote'
export type SettingsChoices = Partial<Record<string, Side>>

export function mergeSettings(base: Settings, local: Settings, remote: Settings, choices: SettingsChoices = {}) {
  const notifications = { ...defaultBookingNotifications, ...remote.booking_notifications }
  const merged: Settings = {
    ...remote,
    hours: [...remote.hours],
    booking_notifications: notifications,
  }
  const changes: {
    key: string; label: string; before: string; local: string; remote: string
    mine: boolean; theirs: boolean; conflict: boolean
  }[] = []

  function compare(key: string, label: string, before: string, mine: string, theirs: string) {
    const localChanged = mine !== before
    const remoteChanged = theirs !== before
    const conflict = localChanged && remoteChanged && mine !== theirs
    if (localChanged || remoteChanged) changes.push({
      key, label, before, local: mine, remote: theirs, mine: localChanged, theirs: remoteChanged, conflict,
    })
    return localChanged && (!remoteChanged || (conflict && choices[key] === 'local'))
  }

  const interval = (hours: Settings['hours'][number]) => hours ? hours.opens + '–' + hours.closes : 'Закрыто'
  for (const [index, day] of days.entries()) {
    if (compare('hours-' + index, 'График работы · ' + day.toLowerCase(), interval(base.hours[index]),
      interval(local.hours[index]), interval(remote.hours[index]))) merged.hours[index] = local.hours[index]
  }

  const labels = {
    step: 'Шаг бронирования',
    digest_at: 'Время ежедневной сводки',
    reminder_minutes: 'Напоминание о бронировании',
    chat_id: 'ID чата',
  } as const
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    const format = (settings: Settings) => {
      const value = settings[key]
      return key === 'step' || key === 'reminder_minutes' ? value + ' мин' : String(value ?? 'Не задан')
    }
    if (compare(key, labels[key], format(base), format(local), format(remote))) Object.assign(merged, { [key]: local[key] })
  }

  for (const [key, label] of bookingEvents) {
    const enabled = (settings: Settings) => Boolean(settings.booking_notifications?.[key])
    const format = (settings: Settings) => enabled(settings) ? 'Включено' : 'Выключено'
    if (compare(key, label, format(base), format(local), format(remote))) notifications[key] = enabled(local)
  }
  return { merged, changes, ready: changes.every(change => !change.conflict || choices[change.key] !== undefined) }
}
