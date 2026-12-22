import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:4173'
const api = 'http://127.0.0.1:8417'
const bookings = '/api/v1/venues/restaurant/reservations'
const sessions = [process.env.TEST_SESSION_A, process.env.TEST_SESSION_B]
assert.ok(sessions.every(Boolean))
const folder = process.env.BOOKING_REPLAY_SCREENSHOTS

async function request(suffix, method = 'GET', body) {
  return fetch(api + bookings + suffix, {
    method,
    headers: { Origin: 'http://127.0.0.1:4173', Cookie: 'booking_session=' + sessions[0], 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })

async function run(width) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  const button = name => page.getByRole('button', { name, exact: true })
  const count = page.getByLabel('Количество гостей', { exact: true })
  const comment = page.locator('textarea')
  const replay = page.getByRole('dialog', { name: 'Бронь уже создана' })
  const merge = page.getByRole('dialog', { name: 'Бронь была изменена' })
  const dialogSave = () => merge.getByRole('button', { name: 'Сохранить изменения', exact: true })
  let bookingId
  let loseResponse = false
  let failRead = false
  let deleteBeforeRead = false
  let updateRequests = 0
  const postedIds = []

  await page.route('https://telegram.org/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.route('**/api/**', async route => {
    const req = route.request()
    const { pathname, search } = new URL(req.url())
    if (pathname === bookings && req.method() === 'POST') {
      bookingId = req.postDataJSON().id
      postedIds.push(bookingId)
    }
    if (pathname === bookings + '/' + bookingId) {
      if (req.method() === 'PATCH') updateRequests++
      if (req.method() === 'GET' && failRead) {
        failRead = false
        return route.abort()
      }
      if (req.method() === 'GET' && deleteBeforeRead) {
        deleteBeforeRead = false
        assert.equal((await request('/' + bookingId + '?version=1', 'DELETE')).status, 204)
      }
    }
    const result = await route.fetch({
      url: api + pathname + search, headers: { ...req.headers(), cookie: 'booking_session=' + sessions[1] },
    })
    if (pathname === bookings && req.method() === 'POST' && loseResponse) {
      loseResponse = false
      assert.equal(result.status(), 201)
      return route.abort()
    }
    await route.fulfill({ response: result })
  })

  async function shot(name) {
    assert.ok(await replay.evaluate(sheet => sheet.scrollWidth <= sheet.clientWidth))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (folder) {
      await mkdir(folder, { recursive: true })
      await page.screenshot({ path: path.join(folder, width + '-' + name + '.png') })
    }
  }

  async function createWithLostResponse() {
    await button('Новая бронь').click()
    await page.locator('input[type=date]').fill('2038-12-03')
    await page.locator('.edit-form select').selectOption('18:30')
    await page.getByLabel('Телефон', { exact: true }).fill('+70000000123')
    await page.getByLabel('Имя гостя', { exact: true }).fill('Тестовый гость')
    await count.fill('4')
    await comment.fill('У окна')
    loseResponse = true
    await button('Сохранить').click()
    await page.getByText(/Проверьте соединение/).waitFor()
    return bookingId
  }

  async function updateCount(id, version, guests) {
    const response = await request('/' + id)
    const { date, time, name, phone, comment } = await response.json()
    const changed = await request('/' + id, 'PATCH', {
      version, fields: { date, time, name, phone, comment, count: guests },
    })
    assert.equal(changed.status, 200, await changed.clone().text())
  }

  try {
    await page.goto(origin)
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await button('Открыть список').click()
    const id = await createWithLostResponse()
    await updateCount(id, 1, 7)
    await count.fill('5')
    await comment.fill('В тихом зале')
    failRead = true
    await button('Сохранить').click()
    await replay.getByRole('button', { name: 'Повторить загрузку' }).waitFor()
    assert.equal(await button('Открыть существующую бронь').count(), 0)
    await shot('network')
    await replay.getByRole('button', { name: 'Вернуться к редактированию' }).click()
    assert.equal(await count.inputValue(), '5')
    assert.equal(await comment.inputValue(), 'В тихом зале')
    failRead = true
    await button('Сохранить').click()
    await replay.getByRole('button', { name: 'Повторить загрузку' }).click()
    await replay.getByRole('button', { name: 'Открыть существующую бронь' }).waitFor()
    assert.ok(postedIds.every(value => value === id))
    await replay.getByText(/Тестовый гость · 7 гостей/).waitFor()
    await replay.getByText(/Тестовый гость · 5 гостей/).waitFor()
    await shot('comparison')
    await replay.getByRole('button', { name: 'Открыть существующую бронь' }).click()
    await merge.getByText('Количество гостей', { exact: true }).waitFor()
    assert.equal(updateRequests, 0)
    assert.ok(await dialogSave().isDisabled())
    await merge.getByRole('radio', { name: /7 гостей/ }).check()
    await updateCount(id, 2, 8)
    await dialogSave().click()
    await merge.getByText('7 → 8', { exact: true }).waitFor()
    assert.equal(updateRequests, 1)
    await dialogSave().click()
    await page.getByText('Бронь сохранена', { exact: true }).waitFor()
    const saved = await (await request('/' + id)).json()
    assert.equal(saved.count, 8)
    assert.equal(saved.comment, 'В тихом зале')
    assert.equal(saved.version, 4)
    assert.equal((await (await request('/' + id + '/history')).json()).length, 4)

    const deleted = await createWithLostResponse()
    assert.notEqual(deleted, id)
    await comment.fill('Черновик после удаления')
    deleteBeforeRead = true
    await button('Сохранить').click()
    await replay.getByText(/Другой сотрудник удалил эту бронь/).waitFor()
    assert.equal(await button('Открыть существующую бронь').count(), 0)
    await shot('deleted')
    await replay.getByRole('button', { name: 'Вернуться к редактированию' }).click()
    assert.equal(await comment.inputValue(), 'Черновик после удаления')
    assert.equal((await request('/' + deleted)).status, 404)
  } finally { await page.close() }
}

try {
  for (const width of [320, 390]) await run(width)
  console.log('Creation replay tested against PostgreSQL at 320 and 390 px.')
} finally { await browser.close() }
