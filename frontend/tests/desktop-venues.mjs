import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
try {
  const page = await browser.newPage()
  let venues = [{ id: 'one', name: 'Заведение из API' }]
  let venueRequests = 0

  await page.route('**/api/v1/**', async route => {
    const pathname = new URL(route.request().url()).pathname
    if (pathname === '/api/v1/auth/desktop/status') return route.fulfill({ json: { mode: 'enabled' } })
    if (pathname === '/api/v1/auth/desktop/session') {
      return route.fulfill({ json: { role: 'waiter', display_name: 'Тест', csrf: 'fixture' } })
    }
    assert.equal(pathname, '/api/v1/venues')
    assert.equal(route.request().method(), 'GET')
    venueRequests++
    await route.fulfill({ json: { role: 'waiter', venues } })
  })

  await page.goto('http://127.0.0.1:4173/desktop.html')
  await page.getByText('Официант · Заведение из API', { exact: true }).waitFor()
  assert.equal(venueRequests, 1)
  venues = [{ id: 'one', name: 'Новое название' }, { id: 'two', name: 'Второе заведение' }]
  await page.reload()
  await page.getByText('Официант · Новое название и Второе заведение', { exact: true }).waitFor()
  assert.equal(venueRequests, 2)
  assert.equal(await page.getByText(/ПивБар|Пицца Паста Гриль|Заведение из API/).count(), 0)
} finally {
  await browser.close()
}
