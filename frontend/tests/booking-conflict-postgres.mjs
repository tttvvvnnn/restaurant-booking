import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const api = 'http://127.0.0.1:8417'
const root = '/api/v1/venues/restaurant/reservations'
const id = randomUUID()
const payload = { id, date: '2032-12-03', time: '18:30', count: 4, name: 'Тестовый гость', phone: '+70000000001', comment: '' }
const cookies = [process.env.TEST_SESSION_A, process.env.TEST_SESSION_B]
assert.ok(cookies.every(Boolean))
async function request(path, method = 'GET', body) {
  return fetch(api + root + path, { method, headers: { Origin: 'http://127.0.0.1:4173', Cookie: 'booking_session=' + cookies[0],
    'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
const browser = await chromium.launch()
try {
  assert.equal((await request('', 'POST', payload)).status, 201)
  const pages = []
  for (const cookie of cookies) {
    const page = await browser.newPage({ viewport: {width:320,height:740}, reducedMotion:'reduce' })
    await page.route('https://telegram.org/**', route => route.fulfill({body:'',contentType:'text/javascript'}))
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url())
      const response = await route.fetch({url:api+url.pathname+url.search,
        headers:{...route.request().headers(),cookie:'booking_session='+cookie}})
      await route.fulfill({response})
    })
    await page.goto('http://127.0.0.1:4173/?tgWebAppStartParam=restaurant_'+id)
    await page.getByRole('button',{name:'Редактировать'}).click()
    pages.push(page)
  }
  const [a,b] = pages
  await a.getByLabel('Количество гостей',{exact:true}).fill('7')
  await a.getByRole('button',{name:'Сохранить',exact:true}).click()
  await a.getByText('Бронь сохранена').waitFor()
  await b.getByLabel('Комментарий',{exact:true}).fill('Стол у окна')
  await b.getByRole('button',{name:'Сохранить',exact:true}).click()
  await b.getByText('Обе правки можно сохранить').waitFor()
  const before = await (await request('/'+id)).json()
  assert.equal(before.count,7)
  assert.equal(before.comment,'')
  await b.getByRole('button',{name:'Сохранить изменения'}).click()
  await b.getByText('Бронь сохранена').waitFor()
  const saved = await (await request('/'+id)).json()
  assert.equal(saved.count,7)
  assert.equal(saved.comment,'Стол у окна')
  assert.equal(saved.version,3)
  assert.equal((await (await request('/'+id+'/history')).json()).length,3)
  console.log('Concurrent booking edit passed with two staff sessions, FastAPI and PostgreSQL.')
} finally { await browser.close() }
