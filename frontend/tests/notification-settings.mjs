import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const output = process.env.NOTIFICATION_SCREENSHOTS
const origin = 'http://127.0.0.1:4173'
const names = ['Пицца Паста Гриль', 'ПивБар']
const venues = [{ id: 'restaurant', name: names[0] }, { id: 'beer-bar', name: names[1] }]
const flags = { digest: true, reminder: true, created: true, changed: true, confirmed: false,
  arrived: false, no_show: false, cancelled: true, deleted: true, new_again: false,
  website_request: true, website_reminder: true,
  closure_created: true, closure_changed: true, closure_reopened: true }
const date = '2026-12-25'

async function run(width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width < 768,
    hasTouch: width < 768, reducedMotion: 'reduce' })
  const configured = new Map(venues.map(({ id }) => [id, {
    hours: Array(7).fill(null), step: 15, chat_id: '-10001', digest_at: '10:00', reminder_minutes: 30,
    version: 1, booking_notifications: { ...flags },
  }]))
  const days = []
  let allowed = true
  await page.route('https://telegram.org/**', route => route.fulfill({ contentType: 'text/javascript', body: '' }))
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (!allowed) return route.fulfill({ status: 403, json: { detail: 'Нет доступа' } })
    if (url.pathname.endsWith('/venues')) return route.fulfill({ json: { venues, role: 'admin' } })
    const id = url.pathname.split('/')[4]
    if (url.pathname.endsWith('/settings')) {
      if (request.method() === 'PATCH') configured.set(id, request.postDataJSON())
      return route.fulfill({ json: configured.get(id) })
    }
    if (url.pathname.endsWith('/reservations')) days.push([id, url.searchParams.get('date')])
    return route.fulfill({ json: [] })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  try {
    await page.goto(origin)
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await button('Настройки').click()
    const switches = page.getByRole('switch')
    await switches.first().waitFor()
    assert.equal(await switches.count(), 15)
    for (const [index, desired] of Object.values(flags).entries()) {
      assert.equal(await switches.nth(index).isChecked(), desired, 'Switch ' + index)
    }
    assert.deepEqual(await Promise.all(['Регулярные уведомления', 'Бронирования', 'Заявки с сайта', 'Мероприятия'].map(
      name => page.getByRole('group', { name, exact: true }).getByRole('switch').count())), [2, 8, 2, 3])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (output && [320, 390].includes(width)) {
      await mkdir(output, { recursive: true })
      await page.screenshot({ path: join(output, width + '-settings.png'), fullPage: true,
        style: '.bottom-action {position: static}' })
    }
    const changed = page.getByRole('switch', { name: 'Мероприятие изменено', exact: true })
    await page.getByText('Мероприятие изменено', { exact: true }).click()
    await page.getByRole('tab', { name: names[1] }).click()
    await page.getByRole('dialog', { name: 'Несохранённые изменения' }).waitFor()
    await button('Продолжить редактирование').click()
    assert.equal(await changed.isChecked(), false)
    await button('Сохранить').click()
    await page.getByText('Настройки сохранены.', { exact: true }).waitFor()
    assert.equal(configured.get('restaurant').booking_notifications.closure_changed, false)
    await page.getByRole('tab', { name: names[1] }).click()
    await changed.waitFor()
    assert.equal(await changed.isChecked(), true)

    await page.goto(origin + '/?tgWebAppStartParam=beer-bar_day_' + date)
    await page.getByRole('heading', { name: 'Брони на 25 декабря' }).waitFor()
    await page.getByText('Бронирований нет', { exact: true }).waitFor()
    assert.deepEqual(days.at(-1), ['beer-bar', date])
    allowed = false
    await button('Обновить').click()
    await page.getByRole('heading', { name: 'Доступ ограничен' }).waitFor()
    assert.equal(await button('Новая бронь').count(), 0)
    const requests = days.length
    await page.goto(origin + '/?tgWebAppStartParam=beer-bar_day_' + date)
    await page.getByText('Попросите администратора выдать вам доступ.', { exact: true }).waitFor()
    assert.equal(days.length, requests)
  } finally { await page.close() }
}

try {
  for (const width of [320, 360, 375, 390, 430, 768, 1280]) await run(width)
  console.log('15 venue notification settings and authorized day links passed at seven widths.')
} finally { await browser.close() }
