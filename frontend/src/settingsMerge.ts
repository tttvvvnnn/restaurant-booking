import type { Settings } from './bookingApi'

export const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
type Notifications = NonNullable<Settings['booking_notifications']>
type Toggle = [keyof Notifications, string, boolean]
export const notificationGroups: ReadonlyArray<[string, readonly Toggle[]]> = [
  ['Регулярные уведомления', [
    ['digest', 'Ежедневная сводка', true],
    ['reminder', 'Напоминание о брони', true],
  ]],
  ['Бронирования', [
    ['created', 'Новая бронь', true],
    ['changed', 'Бронь изменена', true],
    ['confirmed', 'Бронь подтверждена', false],
    ['arrived', 'Гости пришли', false],
    ['no_show', 'Гости не пришли', false],
    ['cancelled', 'Бронь отменена', true],
    ['deleted', 'Бронь удалена', true],
    ['new_again', 'Возврат статуса «Новая»', false],
  ]],
  ['Заявки с сайта', [
    ['website_request', 'Новая заявка', true],
    ['website_reminder', 'Необработанная заявка', true],
  ]],
  ['Мероприятия', [
    ['closure_created', 'Бронирование закрыто', true],
    ['closure_changed', 'Мероприятие изменено', true],
    ['closure_reopened', 'Бронирование открыто', true],
  ]],
]
const toggles = notificationGroups.flatMap(([, entries]) => entries)
export const defaultBookingNotifications = Object.fromEntries(
  toggles.map(([key, , value]) => [key, value]),
) as Notifications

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
    step: 'Интервал бронирования, мин',
    digest_at: 'Время ежедневной сводки',
    reminder_minutes: 'За сколько минут напомнить',
    chat_id: 'ID чата для уведомлений',
  } as const
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    const format = (settings: Settings) => {
      const value = settings[key]
      return key === 'step' || key === 'reminder_minutes' ? value + ' мин' : String(value ?? 'Не задан')
    }
    if (compare(key, labels[key], format(base), format(local), format(remote))) Object.assign(merged, { [key]: local[key] })
  }

  for (const [key, label, defaultValue] of toggles) {
    const enabled = (settings: Settings) => settings.booking_notifications?.[key] ?? defaultValue
    const format = (settings: Settings) => enabled(settings) ? 'Включено' : 'Выключено'
    if (compare(key, label, format(base), format(local), format(remote))) notifications[key] = enabled(local)
  }
  return { merged, changes, ready: changes.every(change => !change.conflict || choices[change.key] !== undefined) }
}
