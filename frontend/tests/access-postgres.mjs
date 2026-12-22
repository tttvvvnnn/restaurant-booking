import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:4173'
const server = 'http://127.0.0.1:8417'
const sessions = [process.env.TEST_SESSION_A, process.env.TEST_SESSION_B]
assert.ok(sessions.every(Boolean))
const expiredSession = process.env.TEST_SESSION_EXPIRED
assert.ok(expiredSession)
const staff = '/api/v1/staff/88002'
const reservations = '/api/v1/venues/restaurant/reservations'
const id = randomUUID()
const booking = {
  id, date: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' }),
  time: '18:30', count: 4, name: 'Гость для проверки доступа ' + id.slice(0, 8), phone: '+70000006492',
  comment: 'Синтетический комментарий для проверки доступа',
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })

async function admin(path, method, status, body) {
  const response = await fetch(server + path, {
    method, headers: { Origin: 'http://127.0.0.1:4173', Cookie: 'booking_session=' + sessions[0], 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.equal(response.status, status, await response.clone().text())
  return response
}

async function employee() {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  const traffic = []
  let hold
  let cookie = sessions[1]
  await page.clock.install()
  await page.addInitScript(() => Object.defineProperty(document, 'hidden', { get: () => false }))
  await page.route('https://telegram.org/**', route => route.fulfill({
    contentType: 'application/javascript',
    body: `window.Telegram={WebApp:{initData:"synthetic",ready(){},
      enableClosingConfirmation(){window.closingGuard=true},
      disableClosingConfirmation(){window.closingGuard=false}}}`,
  }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const { pathname, search } = new URL(request.url())
    const entry = { pathname, method: request.method() }
    traffic.push(entry)
    const response = await route.fetch({
      url: server + pathname + search, headers: { ...request.headers(), cookie: 'booking_session=' + cookie },
    })
    entry.status = response.status()
    if (hold && pathname === reservations && entry.method === 'GET') {
      const current = hold
      hold = undefined
      assert.equal(entry.status, 200)
      assert.ok((await response.json()).some(item => item.id === booking.id))
      current.started()
      await current.release
      // The browser may have already cancelled the request.
      await route.fulfill({ response }).catch(() => {})
      current.finished()
    } else await route.fulfill({ response })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const heading = name => page.getByRole('heading', { name, exact: true })
  async function dayList() {
    await page.goto(origin)
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await button('Открыть список').click()
    await page.getByText(booking.name, { exact: true }).waitFor()
  }
  async function edit() {
    await page.goto(origin + '/?tgWebAppStartParam=restaurant_' + booking.id)
    const lookup = page.waitForResponse(response => response.ok() && response.url().endsWith('/guests/lookup'))
    await button('Редактировать').click()
    await page.getByLabel('Имя гостя', { exact: true }).waitFor()
    await lookup
  }
  function holdDay() {
    let started, release, finished
    const pending = new Promise(resolve => { started = resolve })
    const response = new Promise(resolve => { finished = resolve })
    hold = { started, finished, release: new Promise(resolve => { release = resolve }) }
    return { pending, release, response }
  }
  async function assertRevoked() {
    await heading('Доступ ограничен').waitFor()
    assert.ok(traffic.some(entry => entry.status === 403 && entry.pathname === '/api/v1/venues'))
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.equal(await page.locator('.edit-form, .booking-row, .booking-profile, .history-list').count(), 0)
    assert.equal(await page.getByText(booking.name, { exact: true }).count(), 0)
    assert.equal(await page.getByText(booking.comment, { exact: true }).count(), 0)
    assert.doesNotMatch(await page.locator('body').textContent(), /000 000-64-92|Черновик отдела/)
  }
  return { page, button, heading, traffic, dayList, edit, holdDay, assertRevoked, expire: () => { cookie = expiredSession } }
}

try {
  await admin(staff, 'PUT', 204, { role: 'admin' })
  await admin(reservations, 'POST', 201, booking)
  const list = await employee()
  await list.dayList()

  // The backend rejects an admin endpoint using the same still-authorized session.
  await list.button('Назад').click()
  await admin(staff, 'PUT', 204, { role: 'waiter' })
  await list.button('Настройки').click()
  await list.page.getByText('У вас нет доступа к этому действию.', { exact: true }).waitFor()
  assert.ok(list.traffic.some(entry => entry.status === 403 && /\/settings$|\/staff$/.test(entry.pathname)))
  assert.equal(await list.button('Настройки').count(), 0)
  assert.equal(await list.button('Закрыть бронирование').count(), 0)
  await list.button('Открыть список').click()
  await list.page.getByText(booking.name, { exact: true }).waitFor()

  const expired = await employee()
  await expired.dayList()
  expired.expire()
  await expired.button('Обновить').click()
  await expired.heading('Сеанс истёк').waitFor()
  assert.ok(expired.traffic.some(entry => entry.status === 401))
  assert.equal(await expired.page.locator('.booking-row').count(), 0)
  assert.ok(expired.traffic.every(entry => entry.pathname !== '/api/v1/auth/telegram'))
  await expired.page.close()

  const form = await employee()
  await form.edit()
  await form.page.locator('textarea').fill('Черновик отдела 1')
  await form.page.waitForFunction(() => window.closingGuard === true)

  const conflict = await employee()
  await conflict.edit()
  await conflict.page.getByLabel('Количество гостей', { exact: true }).fill('6')
  await admin(reservations + '/' + booking.id, 'PATCH', 200, { version: 1, fields: { ...booking, count: 7 } })
  await conflict.button('Сохранить').click()
  const dialog = conflict.page.getByRole('dialog', { name: 'Бронь была изменена' })
  await dialog.getByRole('radio', { name: /Ваше изменение/ }).check()
  assert.ok(conflict.traffic.some(entry => entry.status === 409))

  const held = list.holdDay()
  const refresh = list.page.waitForResponse(
    response => response.ok() && response.url().includes('/closures?month='))
  await list.button('Обновить').click()
  await Promise.all([held.pending, refresh])
  await admin(staff, 'DELETE', 204)

  // A parallel background refresh detects the revocation while a real response with guest data is held.
  await list.page.clock.fastForward(30_001)
  await list.assertRevoked()
  held.release()
  await held.response
  await list.assertRevoked()
  const stopped = list.traffic.length
  await list.page.clock.fastForward(120_000)
  await list.page.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  assert.equal(list.traffic.length, stopped)

  await form.button('Сохранить').click()
  await form.assertRevoked()
  assert.equal(await form.page.evaluate(() => window.closingGuard), false)
  await dialog.getByRole('button', { name: 'Сохранить изменения' }).click()
  await conflict.assertRevoked()
  assert.equal(await conflict.page.evaluate(() => window.closingGuard), false)
  const unchanged = await (await admin(reservations + '/' + booking.id, 'GET', 200)).json()
  assert.equal(unchanged.version, 2)
  assert.equal(unchanged.comment, booking.comment)
  console.log('PostgreSQL: two employee sessions, downgrade, revoke during refresh/edit/conflict, and in-flight response passed.')
} finally { await browser.close() }
