import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const id = '9250d31f-9728-40da-a715-4870018e5131'
const initial = {
  id, venue_id: 'beer-bar', name: 'Мария Тестова', phone: '+70000000041', comment: 'Столик у окна',
  date: '2030-12-20', time: '19:00:00', count: 4, version: 1, status: 'new',
  requires_new_time: false, reservation_id: null, history: [],
  created_at: '2030-12-18T14:20:00Z', updated_at: '2030-12-18T14:20:00Z',
}

export async function testWebsiteRequestLifecycle(browser, origin, checkLayout) {
  for (const width of [320, 360, 375, 390, 430, 768, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' })
    let request = { ...initial }
    let fail = true
    let conflict = true
    let releaseFirstLoad
    const firstLoad = new Promise(resolve => { releaseFirstLoad = resolve })
    const booking = {
      id: '36a56f82-edca-49a6-a4a0-479645e5d072', date: initial.date, time: '19:30', count: 4,
      name: initial.name, phone: initial.phone, comment: initial.comment, version: 1, status: 'confirmed',
    }
    const capture = async (label) => {
      await checkLayout(page, width + ' · website request ' + label)
      if (process.env.WEBSITE_REQUEST_SCREENSHOTS && [320, 390].includes(width)) {
        await mkdir(process.env.WEBSITE_REQUEST_SCREENSHOTS, { recursive: true })
        await page.screenshot({
          path: join(process.env.WEBSITE_REQUEST_SCREENSHOTS, width + '-' + label + '.png'), fullPage: true,
        })
      }
    }
    const button = name => page.getByRole('button', { name, exact: true })
    await page.route('https://telegram.org/**', route =>
      route.fulfill({ contentType: 'text/javascript', body: '' }))
    await page.route('**/api/v1/**', async route => {
      const http = route.request()
      const url = new URL(http.url())
      const path = url.pathname
      if (path === '/api/v1/venues') return route.fulfill({
        json: { role: 'waiter', venues: [{ id: 'beer-bar', name: 'ПивБар' }] },
      })
      if (path.endsWith('/website-requests')) {
        if (fail) {
          fail = false
          await firstLoad
          return route.fulfill({ status: 503, json: {} })
        }
        const active = ['new', 'unreachable'].includes(request.status)
        const found = (url.searchParams.get('group') === 'active') === active
          && (!url.searchParams.has('status') || request.status === url.searchParams.get('status'))
        return route.fulfill({ json: { entries: found ? [request] : [], active_count: +active, has_more: false } })
      }
      if (path.endsWith('/website-requests/' + id + '/confirm')) {
        assert.equal(http.postDataJSON().version, request.version)
        request = { ...request, status: 'confirmed', reservation_id: booking.id, version: request.version + 1 }
        return route.fulfill({ json: booking })
      }
      if (path.endsWith('/reservations/' + booking.id)) return route.fulfill({ json: booking })
      if (path.endsWith('/website-requests/' + id)) {
        if (http.method() === 'GET') return route.fulfill({ json: request })
        const change = http.postDataJSON()
        assert.equal(change.version, request.version)
        if (change.action === 'edit' && conflict) {
          conflict = false
          request = { ...request, time: '19:30:00', version: request.version + 1 }
          return route.fulfill({
            status: 409, headers: { 'X-Booking-Error': 'website_request_version_conflict' },
            json: { detail: 'Заявка уже изменена' },
          })
        }
        const status = { edit: request.status, unreachable: 'unreachable', reject: 'rejected', restore: 'new' }[change.action]
        request = {
          ...request, ...change.fields, status, version: request.version + 1,
          history: [{ action: change.action, actor_name: 'Тестовый сотрудник', reason: change.reason,
            comment: change.comment, occurred_at: initial.created_at }, ...request.history],
        }
        return route.fulfill({ json: request })
      }
      return route.fulfill({ json: [] })
    })
    try {
      await page.goto(origin)
      await page.getByRole('button', { name: /ПивБар/ }).click()
      await button('Заявки').click()
      await page.getByText('Загружаем заявки…', { exact: true }).waitFor()
      await capture('loading')
      releaseFirstLoad()
      await page.getByRole('heading', { name: 'Не удалось загрузить заявки' }).waitFor()
      await capture('error')
      await button('Повторить загрузку').click()
      await page.getByText(initial.name, { exact: true }).waitFor()
      await capture('active')
      await page.getByRole('button', { name: /Мария Тестова/ }).click()
      await button('Не дозвонились').waitFor()
      await capture('request')
      await button('Изменить заявку').click()
      await page.getByLabel('Имя', { exact: true }).fill('Мария Тестова длинное имя')
      await button('Отмена').click()
      await page.getByRole('dialog', { name: 'Несохранённые изменения' }).waitFor()
      await capture('unsaved')
      await button('Продолжить редактирование').click()
      await capture('edit')
      await button('Сохранить изменения').click()
      await page.getByRole('dialog', { name: 'Заявка уже изменена' }).waitFor()
      await capture('conflict')
      await button('Вернуться к редактированию').click()
      assert.equal(await page.getByLabel('Имя', { exact: true }).inputValue(), 'Мария Тестова длинное имя')
      await button('Отмена').click()
      await button('Выйти без сохранения').click()
      await button('Назад').click()
      await page.getByRole('button', { name: /Мария Тестова/ }).click()
      await button('Не дозвонились').click()
      await page.locator('.website-request-status').getByText('Не дозвонились').waitFor()
      assert.equal(await button('Не дозвонились').count(), 0)
      await button('Отклонить заявку').click()
      await page.getByLabel('Другая причина').check()
      assert.ok(await button('Отклонить заявку').isDisabled())
      await capture('reject')
      await page.getByLabel('Дополнительный комментарий').fill('Синтетический комментарий')
      await button('Отклонить заявку').click()
      await page.getByRole('heading', { name: 'История действий' }).waitFor()
      await capture('rejected')
      await button('Назад').click()
      await page.getByRole('heading', { name: 'Активных заявок нет' }).waitFor()
      await capture('empty')
      await button('История').click()
      await page.getByRole('button', { name: /Мария Тестова/ }).waitFor()
      await capture('history')
      await page.getByRole('button', { name: /Мария Тестова/ }).click()
      await button('Восстановить заявку').click()
      await button('Не дозвонились').waitFor()
      request = { ...request, status: 'expired', requires_new_time: true }
      await page.reload()
      await page.getByRole('button', { name: /ПивБар/ }).click()
      await button('Заявки').click()
      await button('История').click()
      await page.getByRole('button', { name: /Мария Тестова/ }).click()
      await button('Согласовать новое время').waitFor()
      await capture('expired')
      await button('Согласовать новое время').click()
      await page.getByLabel('Дата', { exact: true }).fill('2030-12-22')
      await page.getByLabel('Время', { exact: true }).fill('19:30')
      await page.getByRole('checkbox', { name: 'Новое время согласовано с гостем' }).check()
      await capture('restore')
      await button('Восстановить заявку').click()
      await button('Не дозвонились').waitFor()
      await button('Подтвердить бронь').click()
      await page.getByRole('dialog', { name: 'Подтвердить бронь?' }).waitFor()
      await capture('confirm')
      await button('Да, подтвердить бронь').click()
      await page.getByRole('status').filter({ hasText: 'Бронь подтверждена' }).waitFor()
      await button('История').click()
      await page.getByRole('button', { name: /Мария Тестова/ }).click()
      await button('Открыть бронь').waitFor()
      await capture('confirmed')
      await button('Открыть бронь').click()
      await page.getByRole('heading', { name: 'Бронирование', exact: true }).waitFor()
    } finally { releaseFirstLoad(); await page.close() }
  }
  console.log('Website request lifecycle, errors, history, and conflicts passed at seven widths.')
}
