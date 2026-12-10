import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const output = process.env.BOOKING_VISUAL_SCREENSHOTS
const date = '2026-12-10'
const venue = { id: 'restaurant', name: 'Пицца Паста Гриль' }
const comment = 'Стол у окна. По возможности подальше от прохода. Детский стул, если будет свободен.'
const statuses = ['confirmed', 'new', 'arrived', 'no_show', 'cancelled']
const bookings = statuses.map((status, index) => ({
  id: 'sample-' + index, date, time: '18:' + String(index * 10).padStart(2, '0'),
  phone: '+70000000001', name: index ? 'Тестовый гость ' + (index + 1) : 'Дмитрий Александрович Тестовый',
  count: 5, comment: index ? '' : comment, status, version: 1,
}))
const activity = [
  { date: '2026-12-08', reservations: 2, guests: 7 },
  { date: '2026-12-09', reservations: 4, guests: 18 },
  { date, reservations: 6, guests: 29 },
]
const event = (id, title, starts_at, ends_at, all_day = false) => ({
  id, title, starts_at, ends_at, all_day, version: 1, comment: '',
})
const events = [
  event('day', 'Дневное мероприятие', date + 'T13:00:00', date + 'T14:30:00'),
  event('night', 'Частное мероприятие', date + 'T18:45:00', '2026-12-11T01:00:00'),
  event('closed', 'Закрыто для мероприятия', '2026-12-12T00:00:00', '2026-12-13T00:00:00', true),
]

async function run(width) {
  const page = await browser.newPage({
    viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: width < 768, reducedMotion: 'reduce',
  })
  let showEvents = false
  let deny = 0
  let lookupFails = false
  const button = name => page.getByRole('button', { name, exact: true })
  const heading = name => page.getByRole('heading', { name, exact: true })
  const protectedRequests = []
  await page.clock.setFixedTime(new Date('2026-12-10T13:40:00Z'))
  await page.route('https://telegram.org/**', route => route.fulfill({
    contentType: 'application/javascript', body: width === 320
      ? 'window.Telegram={WebApp:{initData:"synthetic",ready(){},close(){window.didClose=true}}}' : '',
  }))
  await page.route('**/api/v1/**', route => {
    const { pathname } = new URL(route.request().url())
    protectedRequests.push(pathname)
    if (pathname.endsWith('/venues')) {
      if (lookupFails) return route.abort('failed')
      return deny ? route.fulfill({ status: deny, json: {} }) : route.fulfill({ json: { venues: [venue], role: 'admin' } })
    }
    if (deny) return route.fulfill({ status: deny, json: {} })
    const data = pathname.endsWith('/calendar') ? activity
      : pathname.endsWith('/closures') ? (showEvents ? events : [])
      : pathname.endsWith('/reservations') ? bookings
      : pathname.endsWith('/slots') ? ['18:00'] : []
    return route.fulfill({ json: data })
  })
  async function shot(name) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert.equal(overflow, false, width + ' ' + name)
    if (output && [320, 390].includes(width)) {
      await mkdir(output, { recursive: true })
      await page.screenshot({ path: join(output, width + '-' + name + '.png'), fullPage: name.startsWith('calendar') })
    }
  }
  async function enter() {
    await page.goto('http://127.0.0.1:4173')
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await page.locator('.calendar [data-load="high"]').waitFor()
  }

  try {
    await enter()
    assert.equal(await page.locator('.calendar [data-load="low"]').count(), 1)
    assert.equal(await page.locator('.calendar [data-load="medium"]').count(), 1)
    assert.equal(await page.locator('.calendar [aria-current="date"]').getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await page.locator('.calendar-summary dd').allTextContents(), ['6', '29'])
    await shot('calendar')
    showEvents = true
    await button('Обновить').click()
    await page.locator('.calendar [data-load="high"] .calendar-event-dot').waitFor()
    await page.getByText('18:45–01:00 следующего дня', { exact: true }).waitFor()
    assert.equal(await page.locator('.calendar-summary .closure-summary').count(), 2)
    assert.match(await page.locator('.calendar [data-load="high"]').getAttribute('aria-label'), /мероприятий: 2/)
    await shot('calendar-events')
    const closed = page.locator('.calendar [data-closure="Закрыто"]')
    await closed.focus()
    await closed.press('Enter')
    await page.getByText('Весь день', { exact: true }).waitFor()
    assert.equal(await closed.getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('.calendar [aria-current="date"]').getAttribute('aria-pressed'), 'false')
    await shot('calendar-closed')
    await page.locator('.calendar [aria-current="date"]').click()
    showEvents = false
    await button('Обновить').click()
    await page.locator('.calendar .calendar-event-dot').first().waitFor({ state: 'hidden' })
    await button('Открыть список').click()
    const row = page.locator('.booking-row').first()
    await row.waitFor()
    assert.deepEqual(await page.locator('.day-summary dd').allTextContents(), ['3', '15'])
    assert.equal(await row.locator('.booking-row-comment span').textContent(), comment)
    assert.equal(await page.locator('.booking-row-comment').count(), 1)
    await shot('day')
    await row.getByRole('button', { name: 'Подтверждена' }).click()
    const dialog = page.getByRole('dialog', { name: 'Сменить статус' })
    await dialog.waitFor()
    const colors = await dialog.locator('.booking-status').evaluateAll(nodes =>
      nodes.map(node => getComputedStyle(node).color))
    assert.deepEqual(colors, ['rgb(128, 96, 33)', 'rgb(54, 91, 120)', 'rgb(55, 89, 64)', 'rgb(116, 98, 84)', 'rgb(137, 56, 44)'])
    await shot('statuses')
    await button('Закрыть').click()
    await row.locator('.booking-details').click()
    await page.getByText('+7 000 000-00-01', { exact: true }).waitFor()
    await button('Удалить бронь').waitFor()
    await shot('detail')
    await button('Назад').click()
    await row.waitFor()
    const before = protectedRequests.length
    deny = 401
    await button('Обновить').click()
    await heading('Сеанс истёк').waitFor()
    assert.equal(await page.getByText(bookings[0].name, { exact: true }).count(), 0)
    assert.equal(protectedRequests.slice(before).includes('/api/v1/auth/telegram'), false)
    await shot('http-401')
    await button('Закрыть приложение').click()
    if (width === 320) assert.equal(await page.evaluate(() => window.didClose), true)
    else await page.getByRole('status').getByText(/Закройте эту вкладку/).waitFor()

    deny = 0
    await enter()
    await button('Открыть список').click()
    await row.waitFor()
    deny = 403
    lookupFails = true
    await button('Обновить').click()
    await heading('Не удалось проверить доступ').waitFor()
    assert.equal(await row.count(), 0)
    await shot('access-unverified')
    lookupFails = false
    await button('Повторить проверку').click()
    await heading('Доступ ограничен').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    await shot('http-403')
    deny = 0
    await page.reload()
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await button('Открыть список').click()
    await row.waitFor()
  } finally { await page.close() }
}

try {
  for (const width of [320, 360, 375, 390, 430, 768, 1280]) await run(width)
  console.log('Booking visuals and access screens passed at 320, 360, 375, 390, 430, 768 and 1280 px.')
} finally { await browser.close() }
