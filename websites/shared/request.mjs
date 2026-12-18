const endpointPattern = /^\/api\/[a-z0-9-]+(?:\/[a-z0-9-]+)*(?![\s\S])/

export function createBookingSender({ endpoint, fetcher = globalThis.fetch, makeId } = {}) {
  if (typeof endpoint !== 'string' || !endpointPattern.test(endpoint)) {
    throw new TypeError('Expected a same-origin API path')
  }
  const receiptIds = new Map()
  return async (booking, signal) => {
    const key = JSON.stringify([
      booking.date, booking.time, booking.count, booking.name, booking.phone, booking.comment,
    ])
    if (!receiptIds.has(key)) {
      if (receiptIds.size === 20) receiptIds.delete(receiptIds.keys().next().value)
      receiptIds.set(key, makeId ? makeId() : globalThis.crypto.randomUUID())
    }
    const id = receiptIds.get(key)
    const response = await fetcher(endpoint, {
      method: 'POST', credentials: 'omit', mode: 'same-origin', redirect: 'error',
      cache: 'no-store', referrerPolicy: 'no-referrer', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id, date: booking.date, time: booking.time, count: booking.count,
        name: booking.name, phone: booking.phone, comment: booking.comment,
      }),
    })
    if (!response.ok) return { accepted: false, status: response.status }
    const receipt = await response.json()
    if (receipt?.id !== id) throw new Error('Unconfirmed receipt')
    return { accepted: true }
  }
}

function normalizedFields(form) {
  const values = new FormData(form)
  const name = values.get('name').trim()
  const enteredPhone = values.get('phone').trim()
  let phone = enteredPhone.replace(/[^0-9]/g, '')
  if (phone.length === 10) phone = '7' + phone
  else if (/^8[0-9]{10}$/.test(phone)) phone = '7' + phone.slice(1)
  if (!name) return { error: 'Введите имя.' }
  if (!/^[+0-9() -]+$/.test(enteredPhone) || !/^7[0-9]{10}$/.test(phone)) {
    return { error: 'Введите телефон в формате +7.' }
  }
  return {
    date: values.get('date'), time: values.get('time'), count: Number(values.get('count')),
    name, phone: '+' + phone, comment: values.get('comment').trim(),
  }
}

function mount(form) {
  const endpoint = form.dataset.requestEndpoint
  if (!endpointPattern.test(endpoint || '')) return
  const send = createBookingSender({ endpoint })
  const fieldset = form.querySelector('fieldset')
  const status = form.querySelector('[role=status]')
  const error = form.querySelector('[role=alert]')
  const button = form.querySelector('button')
  let pending = false
  let accepted = false
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (pending || accepted || !form.reportValidity()) return
    const fields = normalizedFields(form)
    error.textContent = fields.error || ''
    if (fields.error) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    pending = true
    fieldset.disabled = true
    button.textContent = 'Отправляем…'
    form.setAttribute('aria-busy', 'true')
    try {
      const result = await send(fields, controller.signal)
      if (result.accepted) {
        accepted = true
        form.reset()
        status.textContent = 'Заявка получена. Мы позвоним, чтобы подтвердить бронь.'
      } else if (result.status === 409 || result.status === 422) {
        error.textContent = 'Не удалось принять заявку. Проверьте данные, дату и время.'
      } else if (result.status === 429) {
        error.textContent = 'Слишком много попыток. Подождите и попробуйте снова.'
      } else {
        error.textContent = 'Не удалось подтвердить отправку. Попробуйте ещё раз с теми же данными.'
      }
    } catch {
      error.textContent = 'Не удалось подтвердить отправку. Попробуйте ещё раз с теми же данными.'
    } finally {
      clearTimeout(timer)
      pending = false
      fieldset.disabled = accepted
      button.textContent = accepted ? 'Заявка отправлена' : 'Отправить заявку'
      form.removeAttribute('aria-busy')
    }
  })
  fieldset.disabled = false
}

if (typeof document !== 'undefined') {
  document.querySelectorAll('form[data-request-endpoint]').forEach(mount)
}
