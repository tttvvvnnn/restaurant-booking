import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || undefined })
const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const venue = { id: 'restaurant', name: 'Пицца Паста Гриль' }
const origin = 'http://127.0.0.1:4173'
const base = { id: 'booking-test', count: 4, name: 'Тестовый гость', phone: '+70000000001',
  date, time: '18:30:00', comment: '', status: 'new', version: 1 }
const folder = process.env.CONFLICT_SCREENSHOTS

async function run(width) {
  let booking = { ...base }, readFails = false, writes = 0, reads = 0, reject = 0
  const context = await browser.newContext({ viewport: { width, height: 740 }, reducedMotion: 'reduce' })
  const page = await context.newPage()
  const button = name => page.getByRole('button', { name, exact: true })
  const shot = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (folder) {
      await mkdir(folder, { recursive: true })
      await page.screenshot({path: path.join(folder, width + '-' + name + '.png')})
    }
  }
  async function edit(p) {
    await p.goto(origin)
    await p.getByRole('button', {name: /Пицца Паста Гриль/}).click()
    await p.getByRole('button', {name:'Открыть список'}).click()
    await p.getByRole('button', {name:/Тестовый гость/}).click()
    await p.getByRole('button', {name:'Редактировать'}).click()
  }
  async function routeApi(route) {
    const req = route.request(), url = new URL(req.url()).pathname
    if (url.endsWith('/' + base.id)) {
      if (req.method() === 'GET') {
        reads++
        if (readFails) return route.abort()
      } else {
        writes++
        if (reject) return route.fulfill({status: reject, json: {detail:'Действие недоступно'}})
        if (booking && req.postDataJSON().version !== booking.version) return route.fulfill({status:409,
          headers:{'X-Booking-Error':'version_conflict'}, json:{detail:'Версия изменилась'}})
        if (booking) booking = { ...booking, ...req.postDataJSON().fields, version: booking.version+1 }
      }
      return booking ? route.fulfill({json:booking}) : route.fulfill({status:404,json:{detail:'Бронь не найдена'}})
    }
    const result = url.endsWith('/venues') ? {venues:[venue],role:'waiter'}
      : url.endsWith('/slots') ? ['18:30','19:00'] : url.endsWith('/reservations') ? (booking ? [booking] : [])
      : url.endsWith('/lookup') ? {name:null,visits:0,comments:[],no_shows:[]} : []
    return route.fulfill({json:result})
  }
  await context.route('https://telegram.org/**', route => route.fulfill({body:'',contentType:'text/javascript'}))
  await context.route('**/api/v1/**', routeApi)
  try {
    await edit(page)
    const colleague = await context.newPage()
    await edit(colleague)
    await colleague.getByLabel('Количество гостей',{exact:true}).fill('7')
    await colleague.getByRole('button',{name:'Сохранить',exact:true}).click()
    await colleague.getByText('Бронь сохранена').waitFor()
    await colleague.close()
    await page.getByLabel('Комментарий',{exact:true}).fill('Стол у окна')
    await button('Сохранить').click()
    await page.getByText('Обе правки можно сохранить').waitFor()
    assert.equal(writes,2)
    await shot('independent')
    await button('Вернуться к редактированию').click()
    assert.equal(await page.locator('textarea').inputValue(),'Стол у окна')
    await button('Сохранить').click()
    await page.getByText('Обе правки можно сохранить').waitFor()
    await page.keyboard.press('Escape')
    await button('Сохранить').click()
    await page.getByText('Обе правки можно сохранить').waitFor()
    const previousWrites = writes
    await button('Сохранить изменения').evaluate(el=>{el.click();el.click()})
    await page.getByText('Бронь сохранена').waitFor()
    assert.equal(writes,previousWrites+1)
    assert.equal(booking.count,7)
    assert.equal(booking.comment,'Стол у окна')
    await shot('success')

    booking={...base}
    await edit(page)
    await page.getByLabel('Количество гостей',{exact:true}).fill('6')
    booking={...booking,count:7,status:'arrived',version:2}
    await button('Сохранить').click()
    await page.getByRole('radio').first().waitFor()
    assert.ok(await button('Сохранить изменения').isDisabled())
    assert.equal(await page.locator('input[type=radio]:checked').count(),0)
    await shot('same-field')
    await page.getByRole('radio',{name:/Ваше изменение/}).check()
    booking={...booking,count:9,comment:'Новая заметка',version:3}
    await button('Сохранить изменения').click()
    await page.getByText('9 гостей',{exact:true}).waitFor()
    assert.ok(await button('Сохранить изменения').isDisabled())
    assert.ok(await page.getByText('6 гостей',{exact:true}).isVisible())
    await shot('mixed')
    await page.getByRole('radio',{name:/Текущее значение/}).check()
    await button('Сохранить изменения').click()
    await page.getByText('Бронь сохранена').waitFor()
    assert.equal(booking.count,9)
    assert.equal(booking.status,'arrived')
    assert.equal(booking.comment,'Новая заметка')

    await edit(page)
    await page.locator('textarea').fill('Локальная заметка')
    booking={...booking,count:8,version:booking.version+1}
    readFails=true
    await button('Сохранить').click()
    await button('Повторить загрузку').waitFor()
    await shot('network')
    const beforeRetry=writes
    readFails=false
    await button('Повторить загрузку').click()
    await page.getByText('Обе правки можно сохранить').waitFor()
    assert.equal(writes,beforeRetry)
    await button('Вернуться к редактированию').click()
    const priorReads=reads
    for (reject of [422,409]) {
      await button('Сохранить').click()
      await page.getByText('Не удалось выполнить действие. Попробуйте снова.',{exact:true}).waitFor()
      assert.equal(reads,priorReads)
      assert.equal(await page.getByRole('dialog').count(),0)
    }
    reject=0; booking=null
    await button('Сохранить').click()
    await button('К списку бронирований').waitFor()
    await shot('deleted')
    await button('К списку бронирований').click()
    assert.equal(booking,null)

    booking={...base}; reject=403
    await edit(page)
    await page.locator('textarea').fill('Локальная заметка')
    const beforeDenial=reads
    await button('Сохранить').click()
    await page.getByText('У вас нет доступа к этому действию.',{exact:true}).waitFor()
    assert.equal(reads,beforeDenial)
    assert.equal(await page.getByRole('dialog').count(),0)
    await button('Открыть список').click()
    await page.getByRole('button', {name:/Тестовый гость/}).waitFor()
  } catch (error) {
    console.error(await page.locator('body').ariaSnapshot())
    throw error
  } finally { await context.close() }
}
try {
  for (const width of [320,390]) await run(width)
  console.log('Concurrent booking scenarios passed at 320 and 390 px.')
} finally { await browser.close() }
