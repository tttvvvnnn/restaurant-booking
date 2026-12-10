export function bookingDateLabel(value: string, full = false) {
  return new Date(value + 'T12:00:00Z').toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', ...(full ? { year: 'numeric' } : {}), timeZone: 'UTC',
  }).replace(/ г\.$/, '')
}

export function bookingHistoryDate(timestamp: string) {
  const instant = new Date(timestamp)
  const date = instant.toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow',
  }).replace(/ г\.$/, '')
  return date + ' · ' + bookingClock(instant.getTime())
}

export function bookingClock(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString('ru-RU', {
    hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow',
  })
}
