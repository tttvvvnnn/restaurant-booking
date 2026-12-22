import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const api = 'http://127.0.0.1:8417'
const root = '/api/v1/venues/'
const cookies = [process.env.TEST_SESSION_A, process.env.TEST_SESSION_B]
assert.ok(cookies.every(Boolean))
async function settings(venue = 'restaurant', body, actor = 0) {
  const response = await fetch(api + root + venue + '/settings', {
    method: body ? 'PATCH' : 'GET',
    headers: { Origin: 'http://127.0.0.1:4173', Cookie: 'booking_session=' + cookies[actor], 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.ok(response.ok, await response.clone().text())
  return response.json()
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const folder = process.env.SETTINGS_CONFLICT_SCREENSHOTS

async function run(width) {
  const snapshot = await settings()
  const originalBar = await settings('beer-bar')
  const baseline = await settings('restaurant', {
    ...snapshot,
    hours: Array.from({ length: 7 }, () => ({ opens: '12:00', closes: '23:00' })),
    reminder_minutes: 30, digest_at: '10:00', step: 15,
    booking_notifications: {
      ...snapshot.booking_notifications, created: false, cancelled: false, arrived: false,
      no_show: false, closure_changed: true,
    },
  })
  const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  const button = name => page.getByRole('button', { name, exact: true })
  const note = page.getByText('Настройки сохранены.', { exact: true })
  const readFail = page.getByRole('button', { name: 'Повторить загрузку' })
  const remind = page.getByLabel('За сколько минут напомнить')
  const sheet = page.getByRole('dialog', { name: 'Настройки были изменены' })
  let failRead = false
  let patchCount = 0
  await page.route('https://telegram.org/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.route('**/api/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.pathname.endsWith('/settings')) {
      if (req.method() === 'GET' && failRead) return route.abort()
      if (req.method() === 'PATCH') patchCount++
    }
    const response = await route.fetch({
      url: api + url.pathname + url.search, headers: { ...req.headers(), cookie: 'booking_session=' + cookies[1] },
    })
    await route.fulfill({ response })
  })
  async function shot(name) {
    assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (folder) {
      await mkdir(folder, { recursive: true })
      await page.screenshot({ path: path.join(folder, width + '-' + name + '.png') })
    }
  }
  async function changeFriday(value) {
    await page.getByRole('button', { name: /^Пятница,/ }).click()
    await page.locator('.schedule-editor:visible').getByLabel('Закрытие', { exact: true }).fill(value)
  }
  async function saveForm(action = 'click') {
    const save = button('Сохранить')
    await save.scrollIntoViewIfNeeded()
    const layout = await save.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return {
        viewport: document.documentElement.clientWidth,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        sticky: getComputedStyle(el.closest('.bottom-action')).position === 'sticky',
        hit: el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      }
    })
    assert.deepEqual(layout, { viewport: width, overflow: false, sticky: true, hit: true })
    await save[action]({ timeout: 5000 })
  }
  try {
    await page.goto('http://127.0.0.1:4173/')
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await button('Настройки').click()
    await page.getByRole('tab', { name: 'ПивБар' }).waitFor()
    assert.equal(await page.getByRole('tab').count(), 2)
    await remind.fill('60')
    await settings('restaurant', {
      ...baseline, hours: baseline.hours.map((day, i) => i === 4 ? { ...day, closes: '01:00' } : day),
      booking_notifications: { ...baseline.booking_notifications, created: true, no_show: true },
    }, 0)
    await page.getByText('Бронь отменена', { exact: true }).click()
    await page.getByText('Мероприятие изменено', { exact: true }).click()
    assert.equal(await page.getByRole('switch', { name: 'Мероприятие изменено' }).isChecked(), false)
    await saveForm()
    await sheet.getByText('Обе правки можно сохранить').waitFor()
    assert.equal((await settings()).reminder_minutes, 30)
    await shot('independent')
    await button('Вернуться к редактированию').click()
    assert.equal(await remind.inputValue(), '60')
    await saveForm('tap')
    await sheet.waitFor()
    await button('Сохранить изменения').click()
    await note.waitFor()
    const combined = await settings()
    assert.equal(combined.reminder_minutes, 60)
    assert.equal(combined.hours[4].closes, '01:00')
    assert.ok(combined.booking_notifications.created && combined.booking_notifications.cancelled)
    assert.ok(combined.booking_notifications.no_show)
    assert.equal(combined.booking_notifications.closure_changed, false)

    await page.getByText('График работы', { exact: false }).click()
    await changeFriday('22:00')
    const remote = await settings('restaurant', {
      ...combined, hours: combined.hours.map((day, i) => i === 4 ? { ...day, closes: '02:00' } : day),
    }, 0)
    failRead = true
    await saveForm()
    await readFail.waitFor()
    assert.equal(await button('Сохранить изменения').count(), 0)
    await shot('network')
    const attempted = patchCount
    failRead = false
    await readFail.click()
    await page.getByRole('radio').first().waitFor()
    assert.equal(patchCount, attempted)
    assert.ok(await button('Сохранить изменения').isDisabled())
    assert.equal(await sheet.getByRole('radio', { checked: true }).count(), 0)
    await shot('same-interval')
    await sheet.getByRole('radio', { name: /Ваше изменение/ }).check()
    await settings('restaurant', {
      ...remote, hours: remote.hours.map((day, i) => i === 4 ? { ...day, closes: '03:00' } : day),
    }, 0)
    await button('Сохранить изменения').click()
    await sheet.getByText('12:00–03:00', { exact: true }).waitFor()
    assert.ok(await button('Сохранить изменения').isDisabled())
    assert.equal(await sheet.getByRole('radio', { checked: true }).count(), 0)
    await sheet.getByRole('radio', { name: /Ваше изменение/ }).check()
    await button('Сохранить изменения').click()
    await note.waitFor()
    assert.equal((await settings()).hours[4].closes, '22:00')
    const expandedSave = patchCount
    await saveForm('tap')
    await note.waitFor()
    assert.equal(patchCount, expandedSave + 1)

    await remind.fill('72')
    await page.getByRole('tab', { name: 'ПивБар' }).click()
    await page.getByRole('dialog', { name: 'Несохранённые изменения' })
      .getByRole('button', { name: 'Выйти без сохранения' }).click()
    await remind.fill(String(originalBar.reminder_minutes + 1))
    await saveForm('tap')
    await note.waitFor()
    assert.equal((await settings()).reminder_minutes, 60)
    assert.equal((await settings('beer-bar')).version, originalBar.version + 1)
    await shotSaved()
  } finally { await page.close() }

  async function shotSaved() {
    if (folder) await page.screenshot({ path: path.join(folder, width + '-saved.png') })
  }
}
try {
  for (const width of [320, 390]) await run(width)
  console.log('Concurrent settings passed at 320 and 390 px with separate admin sessions and PostgreSQL.')
} finally { await browser.close() }
