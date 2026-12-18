export const actionError = 'Не удалось выполнить действие. Попробуйте снова.'
export const networkError = 'Не удалось связаться с сервером. Проверьте соединение и повторите попытку.'

export const fieldMessages: Record<string, string> = {
  phone: 'Введите полный номер телефона.',
  name: 'Введите имя гостя.',
  count: 'Укажите количество гостей от 1 до 999.',
  time: 'Выберите время бронирования.',
  date: 'Укажите дату бронирования.',
  comment: 'Сократите комментарий.',
  title: 'Проверьте название мероприятия.',
  starts_at: 'Проверьте начало мероприятия.',
  ends_at: 'Проверьте окончание мероприятия.',
  step: 'Укажите шаг от 5 до 120 минут.',
  digest_at: 'Укажите время сводки.',
  reminder_minutes: 'Укажите время напоминания от 1 до 1440 минут.',
  chat_id: 'Проверьте ID чата.',
  hours: 'Проверьте график работы.',
  opens: 'Укажите время открытия.',
  closes: 'Укажите время закрытия.',
}
const unavailableTime = 'Это время недоступно для бронирования. Выберите другое.'
const detailFields: Record<string, [string, string]> = {
  'Введите номер в формате +7': ['phone', fieldMessages.phone],
  'Введите ФИО гостя': ['name', fieldMessages.name],
  'Выберите время в пределах графика заведения': ['time', unavailableTime],
  'Бронирование закрыто на это время. Выберите другое время.': ['time', unavailableTime],
  'Выберите доступное время заведения': ['time', unavailableTime],
  'Приём заявок на это время закрыт': ['time', unavailableTime],
  'Укажите местное время с точностью до минуты': ['time', fieldMessages.time],
  'Окончание должно быть позже начала': ['ends_at', 'Окончание должно быть позже начала.'],
}
const businessMessages = new Set([
  'Проверьте время начала и окончания',
  'Закрытие не найдено',
  'В этот период уже есть закрытие бронирования',
  'Проверьте актуальный список броней перед закрытием',
  'Закрытие уже изменилось. Откройте его заново.',
  'Заведение не найдено',
  'Бронь не найдена',
  'Введите полный номер или последние 4 цифры',
  'Повторный запрос относится к другой брони',
  'Не удалось подтвердить первоначальные данные брони',
  'Бронь уже изменилась. Откройте её заново',
  'Настройки были изменены',
  'Должен остаться хотя бы один администратор',
  'Сотрудник должен сначала нажать /start в боте',
  'Заявка не найдена',
  'Заявка уже изменена',
  'Заявка недоступна для восстановления',
  'Заявка уже обработана или просрочена',
  'Статус заявки уже изменён',
  'Согласуйте новую дату и время с гостем',
  'Укажите комментарий для другой причины.',
  'Бронь по этой заявке недоступна',
])

export function describeApiError(status: number, detail: unknown): { message: string; fields: Record<string, string> } {
  if (status === 401) return { message: 'Сеанс истёк. Откройте приложение заново из бота.', fields: {} }
  if (status === 403) return { message: 'У вас нет доступа к этому действию.', fields: {} }
  if (status >= 500) return { message: 'Сервис временно недоступен. Попробуйте позже.', fields: {} }
  if (typeof detail === 'string') {
    const field = Object.hasOwn(detailFields, detail) ? detailFields[detail] : undefined
    if (field) return { message: field[1], fields: { [field[0]]: field[1] } }
    return { message: businessMessages.has(detail) ? detail : actionError, fields: {} }
  }
  const fields: Record<string, string> = {}
  if (status === 422 && Array.isArray(detail)) {
    for (const issue of detail) {
      const loc: unknown = issue?.loc
      if (!Array.isArray(loc) || loc[0] !== 'body') continue
      const path = loc.slice(loc[1] === 'fields' ? 2 : 1)
      const field = path.at(-1)
      if (typeof field === 'string' && Object.hasOwn(fieldMessages, field)) fields[path.join('.')] = fieldMessages[field]
      else if (path[0] === 'hours') fields.hours = fieldMessages.hours
    }
  }
  return { message: actionError, fields }
}
