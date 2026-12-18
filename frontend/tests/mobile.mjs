import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { testWebsiteRequestLifecycle } from './website-request-lifecycle.mjs'

const browser = await chromium.launch()
const origin = 'http://127.0.0.1:4173'
const venue = { id: 'restaurant', name: 'Пицца Паста Гриль' }
const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const booking = {
  id: 'sample-booking', date, time: '18:30', phone: '+70000000001',
  name: 'Анна Волкова', count: 4, comment: '', status: 'confirmed', version: 1,
}
const websiteRequest = {
  id: '9250d31f-9728-40da-a715-4870018e5131', venue_id: venue.id,
  date, time: '18:30:00', count: 4, created_at: date + 'T09:00:00Z', updated_at: date + 'T09:00:00Z',
  status: 'new', version: 1, name: 'Тестовый гость сайта',
}
const websiteContact = {
  ...websiteRequest, phone: '+70000000042', comment: 'Стол у окна', history: [], reservation_id: null,
  requires_new_time: false,
}
const closure = {
  id: 'sample-closure', version: 1, starts_at: date + 'T19:00:00', ends_at: date + 'T21:00:00',
  title: 'Частное мероприятие', comment: '', all_day: false,
}

async function checkLayout(page, label) {
  const problems = await page.evaluate(() => {
    const target = document.querySelector('[data-slot="sheet-content"][data-state="open"]') ?? document.querySelector('main')
    if (!target) return ['missing app surface']
    const buttons = [...target.querySelectorAll('button:not([aria-hidden="true"]), a.dial-link')]
    const undersized = buttons.filter((button) => {
      const { height, width } = button.getBoundingClientRect()
      return width > 0 && height > 0 && height < 44
    })
    const problems = undersized.map((button) => button.textContent.trim() || button.ariaLabel)
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) {
      problems.push('horizontal overflow')
    }
    for (const group of target.querySelectorAll('.booking-actions, .profile-actions, .venue-switch')) {
      const bounds = [...group.children].map((element) => element.getBoundingClientRect())
      for (let i = 1; i < bounds.length; i++) {
        const previous = bounds[i - 1]
        const next = bounds[i]
        if (next.top < previous.bottom && next.left - previous.right < 7.5) {
          problems.push(`insufficient action separation in ${group.className}`)
        }
      }
    }
    return problems
  })
  assert.deepEqual(problems, [], label)
}

try {
  for (const width of [320, 360, 375, 390, 430]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 }, isMobile: true, hasTouch: true,
      reducedMotion: width === 320 ? 'reduce' : 'no-preference',
    })
    await page.route('https://telegram.org/js/telegram-web-app.js', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: `window.Telegram = { WebApp: { initData: '', platform: 'ios',
        ready() {}, openLink(url) { window.dialLocation = url } } }`,
    }))
    const savedSettings = new Map()
    let confirmationPosts = 0
    let websiteConfirmed = false
    let denyWebsiteLink = false
    let hideLinkedVenue = false
    await page.route('**/api/v1/**', (route) => {
      const { pathname } = new URL(route.request().url())
      if (pathname === '/api/v1/venues' && denyWebsiteLink) return route.fulfill({
        status: 401, json: {},
      })
      if (pathname === '/api/v1/venues' && hideLinkedVenue) return route.fulfill({
        json: { role: 'admin', venues: [{ id: 'beer-bar', name: 'ПивБар' }] },
      })
      if (pathname.endsWith('/website-requests/' + websiteRequest.id)) {
        return pathname.includes('/restaurant/')
          ? route.fulfill({ json: websiteConfirmed ? { ...websiteContact, status: 'confirmed' } : websiteContact })
          : route.fulfill({ status: 404, json: { detail: 'Заявка не найдена' } })
      }
      if (pathname.endsWith('/website-requests/' + websiteRequest.id + '/confirm')) {
        assert.equal(route.request().method(), 'POST')
        confirmationPosts += 1
        if (width === 390 && confirmationPosts === 1) return route.fulfill({
          status: 409, json: { detail: 'Бронирование закрыто на это время. Выберите другое время.' },
        })
        websiteConfirmed = true
        return route.fulfill({ json: {
          ...booking, id: 'website-confirmed-booking', name: websiteContact.name, phone: websiteContact.phone,
        } })
      }
      if (pathname.endsWith('/settings') && route.request().method() === 'PATCH') {
        const settings = route.request().postDataJSON()
        savedSettings.set(pathname, settings)
        return route.fulfill({ json: settings })
      }
      const data = pathname.endsWith('/calendar') ? [{ date, reservations: 1, guests: 4 }]
        : pathname.endsWith('/website-requests') ? (
          { entries: pathname.includes('/restaurant/') && !websiteConfirmed ? [websiteRequest] : [],
            active_count: pathname.includes('/restaurant/') && !websiteConfirmed ? 1 : 0, has_more: false }
        )
        : pathname.endsWith('/closures/preview') ? [{ ...booking, minutes_before: 30 }]
        : pathname.endsWith('/closures') ? [closure]
        : pathname.endsWith('/reservations/search') ? (
          route.request().postDataJSON().phone === '0001' ? [booking] : []
        )
        : pathname.endsWith('/reservations') ? [booking]
        : pathname.endsWith('/slots') ? ['18:30']
        : pathname.endsWith('/history') ? [{
          actor_name: 'Мария Соколова', actor_username: 'maria_sokolova', occurred_at: date + 'T18:20:00Z',
          action: 'created', before: {}, after: { status: 'new' },
        }]
        : pathname.endsWith('/lookup') ? { name: null, visits: 0, no_shows: [], comments: [] }
        : pathname.endsWith('/staff') ? [
          { telegram_id: '10001', role: 'admin', display_name: 'Мария Соколова', username: 'maria_sokolova', active: true },
          { telegram_id: '10002', role: 'waiter', display_name: 'Илья Орлов', username: 'ilya_orlov', active: false },
        ]
        : pathname.endsWith('/settings') ? savedSettings.get(pathname) ?? {
          version: 1, hours: Array(7).fill({ opens: '12:00', closes: '00:00' }),
          digest_at: '10:00', step: 15, reminder_minutes: 30, chat_id: null,
        } : {
          venues: [venue, { id: 'beer-bar', name: 'ПивБар' }], role: 'admin',
          version: width === 320 ? undefined : '0.1.0',
        }
      return route.fulfill({ json: data })
    })
    if (width === 390) {
      const trace = []
      const track = req => {
        const path = new URL(req.url()).pathname
        if (path === '/api/v1/venues' || path.includes('/website-requests')) {
          trace.push(req.method() + ' ' + path)
        }
      }
      const start = value => origin + '?tgWebAppStartParam=' + encodeURIComponent(value)
      const restaurantLink = 'request_restaurant_' + websiteRequest.id
      page.on('request', track)

      denyWebsiteLink = true
      await page.goto(start(restaurantLink))
      await page.getByText('Откройте приложение из Telegram-бота.').waitFor()
      assert.deepEqual(trace, ['GET /api/v1/venues'])
      denyWebsiteLink = false
      trace.length = 0

      hideLinkedVenue = true
      await page.goto(start(restaurantLink))
      await page.getByRole('heading', { name: 'Выберите заведение' }).waitFor()
      assert.equal(trace.some(path => path.includes('/website-requests')), false)
      hideLinkedVenue = false
      trace.length = 0

      await page.goto(start('request_restaurant_' + '-'.repeat(36)))
      await page.getByRole('heading', { name: 'Выберите заведение' }).waitFor()
      assert.equal(trace.some(path => path.includes('/website-requests')), false)
      trace.length = 0

      await page.goto(start('request_restaurant_' + websiteRequest.id.toUpperCase()))
      await page.getByRole('heading', { name: websiteContact.name }).waitFor()
      assert.deepEqual(trace, [
        'GET /api/v1/venues',
        'GET /api/v1/venues/restaurant/website-requests/' + websiteRequest.id,
      ])
      await page.getByRole('button', { name: 'Назад' }).click()
      await page.getByRole('heading', { name: 'Заявки', exact: true }).waitFor()
      await page.getByRole('button', { name: /18:30 · Гостей: 4/ }).waitFor()
      await page.getByRole('button', { name: 'Назад' }).click()
      await page.getByRole('button', { name: 'Открыть список' }).waitFor()
      await page.getByRole('button', { name: 'Заявки', exact: true }).click()
      await page.getByRole('heading', { name: 'Заявки', exact: true }).waitFor()
      assert.equal(await page.getByRole('heading', { name: websiteContact.name }).count(), 0)

      await page.goto(start('request_beer-bar_' + websiteRequest.id))
      await page.getByRole('heading', { name: 'Заявка недоступна' }).waitFor()
      assert.equal(await page.getByRole('link', { name: 'Позвонить' }).count(), 0)

      websiteConfirmed = true
      await page.goto(start(restaurantLink))
      await page.getByRole('heading', { name: websiteContact.name }).waitFor()
      await page.getByText('Подтверждена', { exact: true }).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Подтвердить бронь' }).count(), 0)
      assert.equal(confirmationPosts, 0)
      websiteConfirmed = false
      page.off('request', track)
    }
    await page.goto(origin)
    const restaurant = page.getByRole('button', { name: /Пицца Паста Гриль/ })
    await restaurant.waitFor()
    await page.getByRole('button', { name: /ПивБар/ }).waitFor()
    await checkLayout(page, `${width} · venue selection`)
    await restaurant.click()
    await page.getByRole('button', { name: 'Открыть список' }).waitFor()
    await page.locator('.calendar button[data-load="low"]').waitFor()
    assert.equal(await page.locator('.calendar button[aria-pressed="true"]').getAttribute('data-load'), 'low')
    await page.locator('.calendar button[data-closure="Событие"]').waitFor()
    await checkLayout(page, `${width} · calendar`)
    if (width === 320 || width === 390) {
      await page.getByRole('button', { name: 'Заявки', exact: true }).click()
      const queueItem = page.getByRole('button', { name: /18:30 · Гостей: 4/ })
      await queueItem.waitFor()
      assert.equal(await page.getByText(websiteContact.name, { exact: true }).count(), 1)
      await checkLayout(page, `${width} · website request queue`)
      await queueItem.click()
      await page.getByRole('heading', { name: websiteContact.name }).waitFor()
      assert.equal(await page.getByRole('link', { name: 'Позвонить гостю' }).getAttribute('href'), 'tel:+70000000042')
      await checkLayout(page, `${width} · website request detail`)
      const confirmAction = page.getByRole('button', { name: 'Подтвердить бронь' })
      await confirmAction.click()
      const confirmDialog = page.getByRole('dialog', { name: 'Подтвердить бронь?' })
      await confirmDialog.waitFor()
      assert.equal(confirmationPosts, 0)
      await checkLayout(page, `${width} · website request confirmation`)
      await confirmDialog.getByRole('button', { name: 'Отмена' }).click()
      await confirmDialog.waitFor({ state: 'hidden' })
      assert.equal(confirmationPosts, 0)

      await confirmAction.click()
      await confirmDialog.getByRole('button', { name: 'Да, подтвердить бронь' }).click()
      if (width === 390) {
        await confirmDialog.getByRole('alert').getByText(/Время заявки недоступно/).waitFor()
        assert.equal(websiteConfirmed, false)
        await confirmDialog.getByRole('button', { name: 'Повторить подтверждение' }).click()
      }
      await page.getByRole('status').filter({ hasText: 'Бронь подтверждена' }).waitFor()
      await page.getByRole('heading', { name: 'Активных заявок нет' }).waitFor()
      assert.equal(await queueItem.count(), 0)
      assert.equal(confirmationPosts, width === 390 ? 2 : 1)
      const calendarRefreshed = page.waitForRequest(req =>
        new URL(req.url()).pathname === '/api/v1/venues/restaurant/calendar')
      await page.getByRole('button', { name: 'Открыть календарь на дату брони' }).click()
      await calendarRefreshed
      await page.getByRole('button', { name: 'Открыть список' }).waitFor()
      await page.getByRole('button', { name: 'Назад' }).click()
      await page.getByRole('button', { name: /ПивБар/ }).click()
      await page.getByRole('button', { name: 'Заявки', exact: true }).click()
      await page.getByRole('heading', { name: 'Активных заявок нет' }).waitFor()
      assert.equal(await page.getByText(websiteContact.name, { exact: true }).count(), 0)
      await page.getByRole('button', { name: 'Назад' }).click()
      await page.getByRole('button', { name: 'Назад' }).click()
      await restaurant.click()
      await page.getByRole('button', { name: 'Открыть список' }).waitFor()
    }
    if (width === 320) {
      await page.getByRole('button', { name: 'Закрыть бронирование' }).click()
      await page.getByLabel('Название мероприятия').fill('Вечернее мероприятие')
      await page.getByRole('button', { name: 'Проверить брони' }).click()
      await page.getByText('Возможное пересечение', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Подтвердить закрытие' }).waitFor()
      await checkLayout(page, `${width} · closure form and preview`)
      await page.getByRole('button', { name: 'Назад' }).click()
      await page.getByRole('button', { name: 'Выйти без сохранения' }).click()
    }
    await page.getByRole('button', { name: 'Открыть список' }).click()
    const call = page.getByRole('button', { name: 'Позвонить' })
    await call.waitFor()
    await page.getByText('Возможное пересечение', { exact: true }).waitFor()
    await checkLayout(page, `${width} · day list`)
    await page.getByRole('textbox', { name: 'Поиск по телефону' }).fill('0001')
    await page.getByRole('button', { name: 'Найти' }).click()
    await page.getByText('Найдено: 1').waitFor()
    await checkLayout(page, `${width} · search results`)
    await page.getByRole('button', { name: 'Очистить поиск' }).click()
    await call.waitFor()
    await call.click()
    await page.getByRole('dialog', { name: 'Позвонить' }).waitFor()
    await checkLayout(page, `${width} · call sheet`)
    assert.equal(await page.getByRole('link', { name: 'Позвонить' }).getAttribute('href'), 'tel:+70000000001')
    await page.getByRole('link', { name: 'Открыть в браузере' }).click()
    assert.equal(await page.evaluate(() => window.dialLocation), origin + '/call.html#%2B70000000001')
    await page.getByRole('button', { name: 'Закрыть' }).click()

    if (width === 390) {
      const row = page.locator('.booking-row')
      await row.scrollIntoViewIfNeeded()
      const card = await row.boundingBox()
      assert.ok(card)
      const session = await page.context().newCDPSession(page)
      const x = Math.round(card.x + card.width * .7)
      const y = Math.round(card.y + card.height / 2)
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (const delta of [10, 30, 55, 92]) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - delta, y }] })
      }
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.getByRole('button', { name: 'Статус', exact: true }).click({ timeout: 5000 })
      await page.getByRole('heading', { name: 'Сменить статус' }).waitFor()
      await checkLayout(page, `${width} · status sheet`)
      await page.getByRole('button', { name: 'Закрыть' }).click()
    }

    await page.getByRole('button', { name: 'Новая бронь' }).click()
    await page.getByRole('button', { name: 'Сохранить' }).waitFor()
    await checkLayout(page, `${width} · booking form`)
    const dateField = await page.locator('input[type=date]').boundingBox()
    assert.ok(dateField && dateField.x >= 0 && dateField.x + dateField.width <= width)
    await page.getByRole('button', { name: 'Назад' }).click()
    await page.getByRole('button', { name: /Анна Волкова/ }).click()
    await page.getByRole('button', { name: 'Редактировать' }).waitFor()
    await page.getByRole('button', { name: 'Сменить статус', exact: true }).click()
    await page.getByRole('dialog', { name: 'Сменить статус' }).waitFor()
    await page.getByRole('button', { name: 'Закрыть' }).click()
    const confirmation = page.waitForEvent('dialog').then(async (dialog) => {
      assert.equal(dialog.message(), 'Удалить эту бронь?')
      await dialog.dismiss()
    })
    await page.getByRole('button', { name: 'Удалить бронь', exact: true }).click()
    await confirmation
    await page.getByText('История изменений', { exact: true }).click()
    await page.getByText('@maria_sokolova', { exact: true }).waitFor()
    await checkLayout(page, `${width} · booking details`)
    await page.getByRole('button', { name: 'Назад' }).click()
    await page.getByRole('button', { name: 'Назад' }).click()
    await page.getByRole('button', { name: 'Настройки' }).click()
    assert.equal(await page.getByRole('tab', { name: 'Пицца Паста Гриль' }).getAttribute('aria-selected'), 'true')
    await page.getByRole('button', { name: 'Сохранить' }).waitFor()
    const inactiveTab = page.getByRole('tab', { name: 'ПивБар' })
    assert.equal(await inactiveTab.getAttribute('aria-selected'), 'false')
    const inactiveColors = await inactiveTab.evaluate((tab) => {
      const { color, backgroundColor } = getComputedStyle(tab)
      return { color, backgroundColor }
    })
    assert.deepEqual(inactiveColors, { color: 'rgb(33, 74, 59)', backgroundColor: 'rgb(246, 244, 237)' })
    assert.equal(await page.getByText('Версия 0.1.0', { exact: true }).isVisible(), width !== 320)
    const digest = page.getByLabel('Время сводки', { exact: true })
    const digestBounds = await digest.evaluate((input) => {
      const field = input.getBoundingClientRect()
      const panel = input.closest('.panel').getBoundingClientRect()
      return field.left >= panel.left && field.right <= panel.right
    })
    assert.ok(digestBounds, `${width} · digest input stays within notification card`)
    const createdSwitch = page.getByRole('switch', { name: 'Новая бронь', exact: true })
    assert.equal(await page.getByRole('switch').count(), 13)
    assert.equal(await createdSwitch.isChecked(), true)
    await page.getByText('Новая бронь', { exact: true }).click()
    assert.equal(await createdSwitch.isChecked(), false)
    await page.getByRole('button', { name: 'Сохранить' }).click()
    await page.getByText('Настройки сохранены.').waitFor()
    assert.equal(savedSettings.get('/api/v1/venues/restaurant/settings').booking_notifications.created, false)
    await inactiveTab.click()
    await page.getByRole('group', { name: 'Бронирования' }).waitFor()
    assert.equal(await createdSwitch.isChecked(), true)
    await page.getByRole('tab', { name: 'Пицца Паста Гриль' }).click()
    await page.getByRole('group', { name: 'Бронирования' }).waitFor()
    assert.equal(await createdSwitch.isChecked(), false)
    await page.getByText('График работы', { exact: false }).click()
    const weekday = page.getByRole('button', { name: /^Понедельник,/ })
    assert.equal(await page.locator('.schedule-row').count(), 7)
    await weekday.click()
    const activeEditor = page.locator('.schedule-editor:visible')
    const open = await activeEditor.getByLabel('Открытие', { exact: true }).boundingBox()
    const close = await activeEditor.getByLabel('Закрытие', { exact: true }).boundingBox()
    assert.ok(open && close && open.y + open.height <= close.y)
    assert.ok(open.x >= 0 && close.x + close.width <= width)
    await page.getByRole('button', { name: /^Вторник,/ }).click()
    assert.equal(await weekday.getAttribute('aria-expanded'), 'false')
    assert.equal(await page.locator('.schedule-editor:visible').count(), 1)
    await page.getByText('Сотрудники', { exact: true }).click()
    await page.getByRole('textbox', { name: 'Имя или @username' }).fill('@ilya_orlov')
    await page.getByRole('button', { name: /Илья Орлов/ }).click()
    assert.equal(await page.getByRole('button', { name: 'Выдать доступ' }).isEnabled(), true)
    await checkLayout(page, `${width} · admin settings`)
    await page.close()
  }
  await testWebsiteRequestLifecycle(browser, origin, checkLayout)
  console.log('Mobile layout and actions passed at 320, 360, 375, 390 and 430 pixels.')
} finally {
  await browser.close()
}
