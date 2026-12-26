import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { checkCmsContent } from './cms-content.mjs'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  await page.clock.setFixedTime(new Date('2026-12-22T09:00:00Z'))
  const date = '2026-12-22'
  const booking = {
    id: 'booking-1', date, time: '18:30:00', count: 4, name: 'Анна Орлова',
    phone: '+70000001234', comment: 'Стол у окна', status: 'confirmed', version: 1,
  }
  const closure = {
    id: 'closure-1', title: 'Закрытый банкет', starts_at: date + 'T20:00:00+03:00',
    ends_at: date + 'T23:00:00+03:00', comment: '', all_day: false, version: 1,
  }
  const stamp = date + 'T12:00:00+03:00'
  const inquiry = {
    id: 'request-1', date, time: '17:00:00', count: 3, name: 'Мария Белова', status: 'new', version: 1,
    venue_id: 'one', created_at: stamp, updated_at: stamp,
  }
  let venues = [{ id: 'one', name: 'Заведение из API' }]
  let role = 'waiter'
  let venueRequests = 0
  let searchRequests = 0
  const unexpected = []
  page.on('pageerror', error => unexpected.push(error.message))
  const nav = page.getByRole('navigation', { name: 'Панель управления' })
  const select = page.getByRole('combobox', { name: 'Заведение' })
  async function screenshot(name) {
    if (process.env.CMS04_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.CMS04_SCREENSHOTS, 'cms04-' + name + '.png'), fullPage: true })
    }
  }

  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const { pathname, searchParams } = new URL(request.url())
    const method = request.method()
    if (pathname === '/api/v1/auth/desktop/status') return route.fulfill({ json: { mode: 'enabled' } })
    if (pathname === '/api/v1/auth/desktop/session') {
      return route.fulfill({ json: { role, display_name: 'Елена Смирнова', csrf: 'fixture' } })
    }
    if (pathname === '/api/v1/auth/desktop/activity') return route.fulfill({ status: 204 })
    if (pathname === '/api/v1/venues') {
      assert.equal(method, 'GET')
      venueRequests++
      return route.fulfill({ json: { role, venues } })
    }
    if (pathname === '/api/v1/desktop/notifications') return route.fulfill({ json: { unread: 0, entries: [] } })
    if (pathname === '/api/v1/desktop/overview') return route.fulfill({ json: {
      date, metrics: { planned: 1, guests: 4, cancelled: 0, arrived: 0, no_show: 0 },
      previous: 0, pending: 0, new: 0, overdue: [], hours: [], schedule: null, closures: [],
    } })
    if (pathname === '/api/v1/staff') return route.fulfill({ json: [] })
    const [, venue, endpoint] = pathname.match(/^\/api\/v1\/venues\/([^/]+)\/(.+)$/) ?? []
    const populated = venue === 'one'
    if (method === 'GET') assert.equal(request.headers()['x-booking-csrf'], undefined)
    if (endpoint === 'reservations') {
      return route.fulfill({ json: populated && searchParams.get('date') === date ? [booking] : [] })
    }
    if (endpoint === 'calendar') {
      return route.fulfill({ json: populated && searchParams.get('month') === date.slice(0, 7)
        ? [{ date, reservations: 1, guests: 4 }] : [] })
    }
    if (endpoint === 'closures') return route.fulfill({ json: populated ? [closure] : [] })
    if (endpoint === 'closures/closure-1/history' || endpoint === 'reservations/booking-1/history') {
      return route.fulfill({ json: [] })
    }
    if (endpoint === 'slots') return route.fulfill({ json: ['17:00', '18:30', '19:00'] })
    if (endpoint === 'guests/lookup') {
      assert.equal(request.headers()['x-booking-csrf'], 'fixture')
      return route.fulfill({ json: { name: booking.name, visits: 2, no_shows: [], comments: [] } })
    }
    if (endpoint === 'reservations/search') {
      assert.equal(method, 'POST')
      assert.equal(request.headers()['x-booking-csrf'], 'fixture')
      assert.deepEqual(request.postDataJSON(), { phone: '1234' })
      searchRequests++
      return route.fulfill({ json: populated ? [booking] : [] })
    }
    if (endpoint === 'reservations/booking-1' && method === 'PATCH') {
      assert.equal(request.headers()['x-booking-csrf'], 'fixture')
      assert.deepEqual(request.postDataJSON(), { version: 1, status: 'arrived' })
      Object.assign(booking, { status: 'arrived', version: 2 })
      return route.fulfill({ json: booking })
    }
    if (endpoint === 'website-requests') {
      return route.fulfill({ json: { entries: populated ? [inquiry] : [], active_count: Number(populated), has_more: false } })
    }
    if (endpoint === 'website-requests/request-1') {
      return route.fulfill({ json: { ...inquiry, history: [], phone: '+70000002345', comment: 'Нужен детский стул',
        requires_new_time: false, reservation_id: null } })
    }
    if (endpoint === 'settings') {
      assert.equal(role, 'admin')
      return route.fulfill({ json: { version: 1, step: 30, reminder_minutes: 120, digest_at: '10:00',
        chat_id: null, hours: Array.from({ length: 7 }, () => ({ opens: '12:00', closes: '23:00' })) } })
    }
    unexpected.push(method + ' ' + pathname)
    return route.fulfill({ status: 404 })
  })

  await page.goto('http://127.0.0.1:4173/desktop.html')
  await page.getByRole('button', { name: booking.name, exact: true }).waitFor()
  assert.equal(await select.inputValue(), 'one')
  assert.equal(await nav.getByRole('button', { name: /Закрытия|Настройки|Контент/ }).count(), 0)
  assert.equal(venueRequests, 1)
  await page.getByRole('button', { name: 'Свернуть панель' }).click()
  await page.getByRole('button', { name: 'Развернуть панель' }).click()

  venues = [{ id: 'one', name: 'Новое название' }, { id: 'two', name: 'Второе заведение' }]
  await page.reload()
  await select.selectOption('two')
  await page.getByText('Ожидающих заявок нет.').waitFor()
  assert.equal(await page.getByRole('button', { name: booking.name, exact: true }).count(), 0)
  assert.equal(venueRequests, 2)
  await select.selectOption('one')
  await nav.getByRole('button', { name: 'Брони', exact: true }).click()
  await page.getByRole('textbox', { name: 'Поиск по телефону' }).fill('1234')
  await page.getByRole('button', { name: 'Найти' }).click()
  await page.getByRole('heading', { name: 'Результаты поиска' }).waitFor()
  await page.getByRole('button', { name: booking.name, exact: true }).click()
  await page.getByRole('heading', { name: booking.name }).waitFor()
  assert.ok(searchRequests > 0)

  role = 'admin'
  await page.reload()
  await page.getByRole('button', { name: inquiry.name }).waitFor()
  await page.getByRole('button', { name: booking.name, exact: true }).waitFor()
  await screenshot('overview')
  await nav.getByRole('button', { name: 'Календарь' }).click()
  await page.getByText('Броней: 1 · Гостей: 4').waitFor()
  await page.getByText(closure.title, { exact: true }).last().waitFor()
  await screenshot('calendar')
  await page.getByRole('button', { name: 'Список броней' }).click()
  const statusButton = page.getByRole('button', { name: 'Сменить статус: ' + booking.name })
  await statusButton.click()
  await page.getByRole('dialog').getByRole('button', { name: 'Гости пришли' }).click()
  await statusButton.filter({ hasText: 'Гости пришли' }).waitFor()
  await page.getByRole('button', { name: booking.name, exact: true }).click()
  await page.getByRole('heading', { name: booking.name }).waitFor()
  await screenshot('bookings')
  await page.getByRole('button', { name: 'Редактировать' }).click()
  await page.getByText('Визитов: 2 · Неявок: 0').waitFor()
  await screenshot('booking-editor')
  await page.getByRole('button', { name: 'Новая бронь' }).click()
  await page.getByRole('textbox', { name: 'Имя гостя' }).waitFor()
  await screenshot('new-booking')
  await nav.getByRole('button', { name: 'Заявки' }).click()
  await page.getByRole('button', { name: new RegExp(inquiry.name) }).click()
  await page.getByRole('heading', { name: inquiry.name }).waitFor()
  await screenshot('requests')
  await nav.getByRole('button', { name: 'Закрытия' }).click()
  await page.getByRole('button', { name: 'Изменить' }).click()
  await page.getByRole('heading', { name: closure.title }).waitFor()
  await screenshot('closures')
  await nav.getByRole('button', { name: 'Настройки' }).click()
  await page.getByRole('heading', { name: 'Уведомления', exact: true }).waitFor()
  await screenshot('settings')
  assert.deepEqual(unexpected, [])
  await checkCmsContent(page, nav)
} finally {
  await browser.close()
}
