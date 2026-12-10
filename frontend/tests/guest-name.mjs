import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const venue = { id: 'restaurant', name: 'Пицца Паста Гриль' }
const first = '+70000000001', second = '+70000000002', unknown = '+70000000003'
const slow = '+70000000004', offline = '+70000000005'
const anna = 'Анна Тестова', irina = 'Ирина Тестова', boris = 'Борис Тестов'
const folder = process.env.GUEST_NAME_SCREENSHOTS
const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const booking = { id: 'sample-guest', date, time: '18:30', phone: first, name: irina,
  count: 4, comment: '', status: 'confirmed', version: 1 }

async function run(width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true })
  const phone = page.getByLabel('Телефон', { exact: true })
  const name = page.getByLabel('Имя гостя', { exact: true })
  const useName = page.getByRole('button', { name: 'Использовать имя из базы' })
  let requests = 0, patchCount = 0, latest = booking
  let releaseSlow
  const waitSlow = new Promise(resolve => { releaseSlow = resolve })
  await page.route('https://telegram.org/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.route('**/api/v1/**', async route => {
    const { pathname } = new URL(route.request().url())
    if (pathname.endsWith('/lookup')) {
      requests++
      const number = route.request().postDataJSON().phone
      if (number === slow) await waitSlow
      if (number === offline) return route.abort()
      const guestName = { [first]: anna, [second]: boris, [slow]: 'Устаревший результат' }[number]
      return route.fulfill({ json: { name: guestName ?? null, visits: guestName ? (number === second ? 5 : 2) : 0,
        no_shows: [], comments: [] } })
    }
    if (pathname.endsWith('/' + booking.id)) {
      if (route.request().method() === 'PATCH') {
        patchCount++
        if (patchCount === 1) latest = { ...booking, count: 7, version: 2 }
        if (route.request().postDataJSON().version !== latest.version) {
          return route.fulfill({ status: 409, headers: { 'X-Booking-Error': 'version_conflict' }, json: {} })
        }
        const { fields, version } = route.request().postDataJSON()
        latest = { ...latest, ...fields, version: version + 1 }
      }
      return route.fulfill({ json: latest })
    }
    return route.fulfill({ json: pathname.endsWith('/venues') ? { venues: [venue], role: 'waiter' }
      : pathname.endsWith('/slots') ? ['18:30'] : pathname.endsWith('/reservations') ? [latest] : [] })
  })
  async function find(value) {
    const response = page.waitForResponse(r => r.url().endsWith('/guests/lookup'))
    await phone.fill(value)
    await response
  }
  async function expectName(value) {
    await page.waitForFunction(expected => document.querySelector('input[maxlength="160"]').value === expected, value)
  }
  try {
    await page.goto('http://127.0.0.1:4173')
    await page.getByRole('button', { name: /Пицца Паста Гриль/ }).click()
    await page.getByRole('button', { name: 'Открыть список' }).click()
    await page.getByRole('button', { name: 'Новая бронь' }).click()
    await find(first)
    await expectName(anna)
    const requestCount = requests
    await phone.fill('8 (000) 000-00-01')
    await expectName(anna)
    await page.getByText('Визитов: 2 · Неявок: 0').waitFor()
    await phone.fill('0000000001')
    await page.getByText('Визитов: 2 · Неявок: 0').waitFor()
    assert.equal(requests, requestCount)

    await find(unknown)
    await expectName('')
    assert.equal(await page.getByText('Визитов:', { exact: false }).count(), 0)
    await find(first)
    await expectName(anna)
    await find(second)
    await expectName(boris)
    await name.fill('Борис')
    await name.fill(boris)
    await find(first)
    await useName.waitFor()
    await expectName(boris)
    await name.fill(anna)
    assert.equal(await useName.count(), 0)
    await name.fill(irina)

    const delayed = page.waitForRequest(r => r.url().endsWith('/guests/lookup') && r.postDataJSON().phone === slow)
    await phone.fill(slow)
    await delayed
    assert.equal(await useName.count(), 0)
    assert.equal(await page.getByText('Визитов:', { exact: false }).count(), 0)
    await find(second)
    await useName.waitFor()
    const oldResponse = page.waitForResponse(r => r.url().endsWith('/guests/lookup') && r.request().postDataJSON().phone === slow)
    releaseSlow()
    assert.equal(await (await oldResponse).finished(), null)
    await page.getByText('Визитов: 5 · Неявок: 0').waitFor()
    await expectName(irina)
    assert.equal(await page.getByText('Устаревший результат').count(), 0)

    await useName.click()
    await expectName(boris)
    const failed = page.waitForEvent('requestfailed', { predicate: r => r.url().endsWith('/guests/lookup') })
    await phone.fill(offline)
    await failed
    await expectName('')
    assert.equal(await useName.count(), 0)
    assert.equal(await page.getByText('Визитов:', { exact: false }).count(), 0)

    await page.getByRole('button', { name: 'Назад' }).click()
    await page.getByRole('button', { name: 'Выйти без сохранения' }).click()
    await page.getByRole('button', { name: new RegExp(irina) }).click()
    await page.getByRole('button', { name: 'Редактировать' }).click()
    await useName.waitFor()
    await expectName(irina)
    const bounds = await useName.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.height >= 44)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (folder) {
      await mkdir(folder, { recursive: true })
      await page.screenshot({ path: path.join(folder, width + '-guest-name.png'), fullPage: true })
    }
    await page.getByLabel('Комментарий', { exact: true }).fill('Стол у окна')
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await page.getByRole('button', { name: 'Вернуться к редактированию' }).click()
    await expectName(irina)
    await useName.waitFor()
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await page.getByRole('button', { name: 'Сохранить изменения', exact: true }).click()
    await page.getByText('Бронь сохранена').waitFor()
    assert.equal(latest.comment, 'Стол у окна')
    assert.equal(latest.count, 7)

    await page.getByRole('button', { name: new RegExp(irina) }).click()
    await page.getByRole('button', { name: 'Редактировать' }).click()
    await useName.click()
    await expectName(anna)
    latest = { ...latest, phone: second, version: latest.version + 1 }
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
    const contact = page.getByRole('group', { name: 'Телефон и имя гостя' })
    await contact.waitFor()
    assert.ok(await page.getByRole('button', { name: 'Сохранить изменения' }).isDisabled())
    await contact.getByRole('radio', { name: /Ваше изменение/ }).check()
    if (folder) await page.screenshot({ path: path.join(folder, width + '-contact-choice.png') })
    await page.getByRole('button', { name: 'Сохранить изменения' }).click()
    await page.getByText('Бронь сохранена').waitFor()
    assert.equal(latest.phone, first)
    assert.equal(latest.name, anna)
  } finally { releaseSlow(); await page.close() }
}
try {
  for (const width of [320, 390]) await run(width)
  console.log('Guest name and conflict scenarios passed at 320 and 390 px.')
} finally { await browser.close() }
