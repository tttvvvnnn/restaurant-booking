import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const folder = process.env.UI_RELIABILITY_SCREENSHOTS
const venue = { id: 'restaurant', name: 'Пицца Паста Гриль' }
const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const guest = { date: day, time: '18:00', phone: '+79000000001', name: 'Дмитрий Тестовый',
  id: 'sample-guest', count: 5, comment: 'Стол у окна.\nПодальше от прохода. ' + 'Длинный'.repeat(13),
  status: 'confirmed', version: 1 }
const settings = { hours: Array(7).fill({ opens: '12:00', closes: '23:00' }), version: 1,
  step: 15, digest_at: '10:00', reminder_minutes: 30, chat_id: null }

async function run(width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  const button = name => page.getByRole('button', { name, exact: true })
  let loadDay
  let gate = new Promise(resolve => { loadDay = resolve })
  let dayMode = 'error'
  let failSave = true
  let failCalendar = false
  let failClosures = false
  let showClosure = false
  let releaseOldSearch
  const oldSearch = new Promise(resolve => { releaseOldSearch = resolve })
  let saveBooking
  let markSaveStarted
  const saveStarted = new Promise(resolve => { markSaveStarted = resolve })
  await page.route('https://telegram.org/**', route => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.Telegram={WebApp:{initData:"",ready(){},enableClosingConfirmation(){window.closingGuard=true},disableClosingConfirmation(){window.closingGuard=false}}}',
  }))
  await page.route('**/api/**', async route => {
    const { pathname } = new URL(route.request().url())
    const method = route.request().method()
    if (pathname.endsWith('/reservations') && method === 'GET') {
      if (gate) await gate
      if (dayMode === 'error') return route.fulfill({ status: 503, json: { detail: 'internal' } })
      return route.fulfill({ json: dayMode === 'empty' ? [] : [guest] })
    }
    if (pathname.endsWith('/reservations') && method === 'POST') {
      if (failSave) return route.fulfill({ status: 422, json: {
        detail: [{ loc: ['body', 'count'], msg: 'bad count' }],
      } })
      await new Promise(resolve => { saveBooking = resolve; markSaveStarted() })
      return route.fulfill({ status: 201, json: guest })
    }
    let json = []
    if (pathname.endsWith('/venues')) json = { venues: [venue, { id: 'beer-bar', name: 'ПивБар' }], role: 'admin' }
    if (pathname.endsWith('/calendar')) {
      if (failCalendar) return route.fulfill({ status: 503, json: {} })
      json = [{ date: day, reservations: 1, guests: 5 }]
    }
    if (pathname.endsWith('/closures') && failClosures) return route.fulfill({ status: 503, json: {} })
    if (pathname.endsWith('/closures') && showClosure) json = [{
      id: 'existing-event', version: 1, title: 'Закрыто для мероприятия', comment: 'Исходный комментарий',
      starts_at: day + 'T19:00:00', ends_at: day + 'T20:00:00', all_day: false,
    }]
    if (pathname.endsWith('/slots')) json = ['18:00']
    if (pathname.endsWith('/settings')) json = settings
    if (pathname.endsWith('/search')) {
      const { phone } = route.request().postDataJSON()
      if (phone === '2222') {
        await oldSearch
        return route.fulfill({ json: [{ ...guest, name: 'Устаревший результат' }] })
      }
      if (phone === '0001') json = [
        { ...guest, date: '2026-12-25' }, { ...guest, id: 'old', date: '2025-12-25', comment: ' ' },
      ]
    }
    if (pathname.endsWith('/lookup')) json = { name: null, visits: 0,
      no_shows: [{ ...guest, date: '2025-12-25' }], comments: [{ ...guest, date: '2026-12-25' }] }
    if (pathname.endsWith('/history')) json = [{ action: 'updated', before: {}, after: {}, occurred_at: '2026-12-24T21:15:00Z' }]
    return route.fulfill({ json })
  })

  async function shot(name) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    if (folder) {
      await mkdir(folder, { recursive: true })
      await page.screenshot({ path: path.join(folder, width + '-' + name + '.png') })
    }
  }
  async function back() { await button('Назад').click() }
  async function guard() { await page.getByRole('dialog', { name: 'Несохранённые изменения' }).waitFor() }

  try {
    await page.goto('http://127.0.0.1:4173')
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await button('Открыть список').click()
    await page.getByText('Загружаем брони…', { exact: true }).waitFor()
    assert.equal(await page.locator('.day-summary .booking-metrics').count(), 0)
    await shot('loading')
    loadDay(); gate = undefined
    await page.getByRole('heading', { name: 'Не удалось загрузить брони' }).waitFor()
    assert.equal(await page.locator('.day-summary .booking-metrics').count(), 0)
    await shot('first-error')
    dayMode = 'empty'
    await button('Повторить загрузку').click()
    await page.getByRole('heading', { name: 'Бронирований нет' }).waitFor()
    await page.locator('.day-summary .booking-metrics').waitFor()
    assert.deepEqual(await page.locator('.day-summary .booking-metrics dd').allTextContents(), ['0', '0'])
    await shot('empty')
    dayMode = 'ready'
    await button('Обновить').click()
    await page.getByText(guest.name, { exact: true }).waitFor()
    assert.ok(await page.locator('.booking-row-comment').innerText().then(text => text.includes('Длинный'.repeat(13))))
    await shot('booking')
    dayMode = 'error'
    await button('Обновить').click()
    await page.getByText(/Не удалось обновить данные/).waitFor()
    assert.ok(await page.getByText(guest.name, { exact: true }).isVisible())
    await shot('stale')
    dayMode = 'ready'
    const search = page.getByRole('textbox', { name: 'Поиск по телефону' })
    await search.fill('0001')
    await button('Найти').click()
    await page.getByText('25 декабря 2025', { exact: true }).waitFor()
    await page.getByText('25 декабря 2026', { exact: true }).waitFor()
    assert.equal(await page.locator('.booking-row-comment').count(), 1)
    await shot('search')
    const oldRequest = page.waitForRequest(request => request.url().endsWith('/search') && request.postDataJSON().phone === '2222')
    await search.fill('2222')
    await button('Найти').click()
    await oldRequest
    await search.fill('1111')
    await button('Найти').click()
    await page.getByRole('heading', { name: 'Ничего не найдено' }).waitFor()
    releaseOldSearch()
    assert.equal(await page.getByText('Устаревший результат').count(), 0)
    await button('Очистить поиск').click()
    await page.getByRole('button', { name: /Дмитрий Тестовый/ }).click()
    await button('История изменений').click()
    await page.getByText('25 декабря 2026 · 00:15').waitFor()
    await button('Редактировать').click()
    await button('История неявок').click()
    await page.getByText(/25 декабря 2025 · 18:00/).waitFor()
    await button('Прошлые комментарии').click()
    await page.getByText(/25 декабря 2026 · Стол у окна/).waitFor()
    await page.locator('textarea').fill('Изменение')
    await back()
    await guard()
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('textarea').inputValue(), 'Изменение')
    await page.locator('textarea').fill(guest.comment)
    await back()
    assert.equal(await page.getByRole('dialog').count(), 0)

    await button('Новая бронь').click()
    const name = page.getByLabel('Имя гостя', { exact: true })
    await name.fill('Тестовый черновик')
    await page.waitForFunction(() => window.closingGuard === true)
    await back()
    await guard()
    await shot('unsaved')
    await button('Продолжить редактирование').click()
    await page.getByLabel('Телефон', { exact: true }).fill('+7 000')
    await button('Сохранить').click()
    await page.getByText('Выберите время бронирования.', { exact: true }).waitFor()
    await page.getByText('Введите полный номер телефона.', { exact: true }).waitFor()
    await shot('validation')
    await page.locator('.edit-form select').selectOption('18:00')
    await page.getByLabel('Телефон', { exact: true }).fill('+79000000001')
    await button('Сохранить').click()
    await page.getByText('Укажите количество гостей от 1 до 999.').waitFor()
    assert.equal(await name.inputValue(), 'Тестовый черновик')
    await page.getByLabel('Количество гостей', { exact: true }).fill('3')
    assert.equal(await page.getByText('Укажите количество гостей от 1 до 999.').count(), 0)
    failSave = false
    await button('Сохранить').click()
    await saveStarted
    await page.getByRole('button', { name: 'Сохраняем…' }).waitFor()
    await back()
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.waitForFunction(() => document.querySelector('.edit-form') !== null)
    assert.equal(typeof saveBooking, 'function')
    saveBooking()
    await page.getByRole('heading', { name: /Брони на/ }).waitFor()
    await page.waitForFunction(() => window.closingGuard === false)

    await back()
    await button('Настройки').click()
    await page.getByLabel('За сколько минут напомнить').fill('60')
    await page.getByRole('tab', { name: 'ПивБар' }).click()
    await guard()
    await button('Выйти без сохранения').click()
    assert.equal(await page.getByRole('tab', { name: 'ПивБар' }).getAttribute('aria-selected'), 'true')
    await page.getByLabel('За сколько минут напомнить').waitFor()
    await back()
    await button('Закрыть бронирование').click()
    await page.getByLabel('Название мероприятия').fill('Синтетическое мероприятие')
    await back()
    await guard()
    await button('Продолжить редактирование').click()
    assert.equal(await page.getByLabel('Название мероприятия').inputValue(), 'Синтетическое мероприятие')
    failCalendar = true
    failClosures = true
    await back()
    await button('Выйти без сохранения').click()
    await button('Следующий месяц').click()
    await page.getByRole('heading', { name: 'Не удалось загрузить календарь' }).waitFor()
    await page.getByText('Не удалось загрузить данные о мероприятиях.').waitFor()
    assert.equal(await page.locator('.calendar-summary .booking-metrics').count(), 0)
    await shot('calendar-error')
    failCalendar = false
    failClosures = false
    showClosure = true
    await button('Предыдущий месяц').click()
    await page.locator('.calendar button[data-closure]').click()
    await button('Изменить закрытие').click()
    const title = page.getByLabel('Название мероприятия')
    await title.fill('Новое название')
    await back()
    await guard()
    await button('Продолжить редактирование').click()
    await title.fill('Закрыто для мероприятия')
    await back()
    await button('Изменить закрытие').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
  } finally { loadDay(); saveBooking?.(); releaseOldSearch(); await page.close() }
}

try {
  for (const width of [320, 390]) await run(width)
  console.log('Booking UI reliability states at 320 and 390 px passed.')
} finally { await browser.close() }
