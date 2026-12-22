import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const api = 'http://127.0.0.1:8417'
const endpoint = '/api/v1/venues/restaurant/reservations'
const sessions = [process.env.TEST_SESSION_A, process.env.TEST_SESSION_B]
assert.ok(sessions.every(Boolean))
const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const target = {
  id: randomUUID(), date, time: '18:30', phone: '+70000004987', name: 'Тестовый гость', count: 4,
  comment: 'Синтетический комментарий.\n'.repeat(30),
}

async function other(suffix, method, body, expected) {
  const response = await fetch(api + endpoint + suffix, {
    method,
    headers: { Origin: 'http://127.0.0.1:4173', Cookie: 'booking_session=' + sessions[1], 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, expected, await response.clone().text())
}

const page = await browser.newPage({ viewport: { width: 390, height: 800 }, reducedMotion: 'reduce' })
let dayRequests = 0
let held
try {
  await page.clock.install()
  await page.addInitScript(() => {
    window.testHidden = false
    Object.defineProperty(document, 'hidden', { get: () => window.testHidden })
  })
  await page.route('https://telegram.org/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.route('**/api/**', async route => {
    const req = route.request()
    const { pathname, search } = new URL(req.url())
    const day = pathname === endpoint && req.method() === 'GET'
    if (day) dayRequests++
    const response = await route.fetch({
      url: api + pathname + search, headers: { ...req.headers(), cookie: 'booking_session=' + sessions[0] },
    })
    if (day && held) {
      const current = held
      held = undefined
      current.ready()
      await current.release
    }
    await route.fulfill({ response })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const row = () => page.locator('.booking-row').filter({ hasText: target.name })
  await page.goto('http://127.0.0.1:4173')
  await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
  await button('Открыть список').click()
  await page.getByText(/Обновлено в/).waitFor()

  await other('', 'POST', target, 201)
  await page.clock.fastForward(30_001)
  await row().getByRole('button', { name: 'Новая', exact: true }).waitFor()
  await other('/' + target.id, 'PATCH', { version: 1, fields: { ...target, count: 7 } }, 200)
  await button('Обновить').click()
  await row().getByText('Гостей: 7').waitFor()
  await page.evaluate(() => window.scrollTo(0, 250))
  const scroll = await page.evaluate(() => window.scrollY)
  assert.ok(scroll > 0)

  await page.evaluate(() => { window.testHidden = true; document.dispatchEvent(new Event('visibilitychange')) })
  const paused = dayRequests
  await page.clock.fastForward(90_001)
  assert.equal(dayRequests, paused)
  await other('/' + target.id, 'PATCH', { version: 2, status: 'confirmed' }, 200)
  await page.evaluate(() => { window.testHidden = false; window.dispatchEvent(new Event('focus')) })
  await row().getByRole('button', { name: 'Подтверждена', exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.scrollY), scroll)

  let ready, release
  const started = new Promise(resolve => { ready = resolve })
  held = { ready, release: new Promise(resolve => { release = resolve }) }
  const before = dayRequests
  await button('Обновить').click()
  await started
  await button('Обновить').click()
  assert.equal(dayRequests, before + 1)
  await row().getByRole('button', { name: 'Подтверждена', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Гости пришли', exact: true }).click()
  await row().getByRole('button', { name: 'Гости пришли', exact: true }).waitFor()
  const reread = page.waitForResponse(response => response.url().includes('/reservations?date=') && response.ok())
  release()
  await reread
  await row().getByRole('button', { name: 'Гости пришли', exact: true }).waitFor()

  const search = page.getByRole('textbox', { name: 'Поиск по телефону' })
  const suffix = target.phone.slice(-4)
  await search.fill(suffix)
  await button('Найти').click()
  await row().getByRole('button', { name: 'Гости пришли', exact: true }).waitFor()
  await other('/' + target.id + '?version=4', 'DELETE', undefined, 204)
  await page.clock.fastForward(30_001)
  await page.getByRole('heading', { name: 'Ничего не найдено' }).waitFor()
  assert.equal(await search.inputValue(), suffix)
  await button('Очистить поиск').click()
  await page.getByText(/Обновлено в/).waitFor()
  assert.equal(await row().count(), 0)
  assert.ok(await page.getByRole('heading', { name: /Брони на/ }).isVisible())
  console.log('Live booking refresh, visibility, stale replies and two PostgreSQL sessions passed.')
} finally { await browser.close() }
