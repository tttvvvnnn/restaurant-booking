import assert from 'node:assert/strict'
import { join } from 'node:path'

const prefix = '/api/v1/cms/sites'
const uploadId = 'a'.repeat(64)
const stamp = '2026-12-22T11:32:00Z'
const sites = [{ id: 'beer-bar', name: 'ПивБар', timezone: 'Europe/Moscow' }, { id: 'restaurant', name: 'Пицца Паста Гриль', timezone: 'Europe/Moscow' }]
const fixtures = name => Object.fromEntries(Object.entries({
  hero: { name, kind: 'Вечера в хорошей компании', intro: 'Встречаемся за общим столом.', heroAlt: 'Зал ресторана' },
  about: { story: 'О нас', text: 'Вечера в хорошей компании.', aboutAlt: '' },
  feature: { feature: 'Авторская кухня', detail: 'Блюда в печи.' },
  menu: { menuTitle: 'Меню кухни', menuNote: 'Основное меню.' },
  drinks: { card: name === 'ПивБар' ? 'Пивная карта' : 'Винная карта', drinksNote: 'Сезонные напитки.' },
  gallery: { entries: "[]" },
  promos: { entries: JSON.stringify([{ id: "soon", title: "Скоро", startsAt: "2099-01-01T10:00:00Z", visible: true }]) },
  events: { entries: "[]" },
  menuCatalog: { photos: [], categories: [{ id: 'mains', name: 'Основное', description: '', visible: true,
    items: [{ id: 'example', title: 'Пробная позиция', description: '', composition: '', visible: true, available: true,
      variants: [{ id: 'portion', size: '100', unit: 'г', amountMinor: 39000, available: true }] }] }] },
  drinksCatalog: { photos: [], categories: [] },
  contacts: { address: 'Примерная улица, 12', phone: '+7 000 000‑00‑01', email: 'hello@example.com',
    vk: 'https://vk.example/pub', mapUrl: '', hours: ['Пн–Чт 12:00–23:00', 'Пт–Сб 12:00–01:00'] },
  structure: { order: ['about', 'kitchen', 'feature', 'gallery', 'promos', 'events', 'reserve', 'contacts'],
    about: true, kitchen: true, feature: true, gallery: true, promos: false, events: false,
    reserve: true, menu: true, drinks: true },
}).map(([key, data]) => [key, { key, revision: 0, data, updatedAt: null, updatedBy: null }]))

export async function checkCmsContent(page, nav) {
  const bar = fixtures('ПивБар')
  const restaurant = fixtures('Пицца Паста Гриль')
  const original = structuredClone(bar)
  const published = structuredClone(bar)
  let publicVersion = 'v1'
  let attemptedKey
  let initialized = false
  let concurrent = false
  let writes = 0
  const chooserBase = '/api/v1/cms/chooser'
  const initialChooser = { version: 'v1', title: 'Выберите ресторан', subtitle: '', description: '',
    seoTitle: '', seoDescription: '', cards: [
      { id: 'bar', name: 'ПивБар', intro: '', visible: true, button: 'Перейти на сайт', imageWidths: {} },
      { id: 'italia', name: 'Пицца Паста Гриль', intro: '', visible: true, button: 'Перейти на сайт', imageWidths: {} },
    ] }
  let chooserDraft = { revision: 0, snapshot: initialChooser }
  let chooserPublished = initialChooser
  let media
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDbQAAAAASUVORK5CYII=", "base64")
  async function screenshot(name) {
    if (process.env.CMS05_SCREENSHOTS) await page.screenshot({
      path: join(process.env.CMS05_SCREENSHOTS, 'cms05-' + name + '.png'), fullPage: true,
    })
  }
  await page.route('**/api/v1/cms/**', async route => {
    const request = route.request()
    const { pathname } = new URL(request.url())
    if (pathname === chooserBase + '/draft') {
      if (request.method() === 'PATCH') {
        assert.equal(request.headers()['x-booking-csrf'], 'fixture')
        const patch = request.postDataJSON()
        assert.equal(patch.revision, chooserDraft.revision)
        chooserDraft = { revision: chooserDraft.revision + 1, snapshot: patch.snapshot }
      }
      return route.fulfill({ json: chooserDraft })
    }
    if (pathname.startsWith(chooserBase + '/preview/'))
      return route.fulfill({ contentType: 'text/html', body: '<h1>' + chooserDraft.snapshot.title + '</h1>' })
    if (pathname === chooserBase + '/publication')
      return route.fulfill({ json: { snapshot: chooserPublished, history: [chooserPublished, initialChooser] } })
    if (pathname === chooserBase + '/publish') {
      assert.deepEqual(request.postDataJSON(), chooserDraft)
      chooserPublished = { ...chooserDraft.snapshot, version: 'v2' }
      return route.fulfill({ json: chooserPublished })
    }
    if (pathname === chooserBase + '/restore') {
      assert.equal(request.postDataJSON().version, 'v1')
      chooserDraft = { revision: chooserDraft.revision + 1, snapshot: initialChooser }
      return route.fulfill({ json: chooserDraft })
    }
    if (pathname === prefix) return route.fulfill({ json: sites })
    const [, id, endpoint] = pathname.slice(prefix.length).split('/')
    const target = id === 'beer-bar' ? bar : restaurant
    if (endpoint === 'media') {
      if (request.method() === 'POST') {
        assert.equal(id, 'beer-bar')
        assert.equal(request.headers()['x-file-name'], 'gallery.png')
        assert.deepEqual(request.postDataBuffer(), image)
        media = { id: uploadId, name: 'gallery.png', kind: 'image', bytes: image.length, alt: '', width: 1, height: 1 }
        return route.fulfill({ status: 201, json: media })
      }
      if (pathname.endsWith('/usage')) return route.fulfill({ json: ['Черновик: gallery'] })
      if (pathname.endsWith('/thumb')) return route.fulfill({ contentType: 'image/png', body: image })
      return route.fulfill({ json: id === 'beer-bar' && media ? [media] : [] })
    }
    if (endpoint === 'sections' && request.method() === 'GET') {
      return route.fulfill({ json: Object.values(target).filter(section => initialized || !section.key.endsWith('Catalog')) })
    }
    if (endpoint === 'sections' && request.method() === 'POST') {
      assert.equal(request.headers()['x-booking-csrf'], 'fixture')
      initialized = true
      return route.fulfill({ json: Object.values(target) })
    }
    if (endpoint === 'sections' && request.method() === 'PATCH') {
      assert.equal(id, 'beer-bar')
      assert.equal(request.headers()['x-booking-csrf'], 'fixture')
      assert.match(request.headers()['idempotency-key'], /^[0-9a-f-]{36}$/)
      const key = pathname.split('/').at(-1)
      const row = target[key]
      const patch = request.postDataJSON()
      writes++
      if (concurrent && key === 'hero') {
        concurrent = false
        row.data.kind = 'Место для тёплых встреч'
        row.revision++
        row.updatedAt = stamp
        row.updatedBy = 'Алексей'
        return route.fulfill({ status: 409, json: { detail: {
          code: 'cms_conflict', current: row, fields: ['kind'],
        } } })
      }
      assert.equal(patch.baseRevision, row.revision)
      Object.assign(row.data, patch.changes)
      row.revision++
      row.updatedAt = stamp
      row.updatedBy = 'Елена Смирнова'
      return route.fulfill({ json: row })
    }
    if (endpoint === 'publications' && request.method() === 'GET') {
      const entry = { version: publicVersion, current: true, sections: ['hero'], summary: '',
        publishedAt: null, publishedBy: null }
      const changed = id === 'beer-bar' ? Object.keys(bar).filter(key =>
        JSON.stringify(bar[key].data) !== JSON.stringify(published[key].data)) : []
      return route.fulfill({ json: { version: publicVersion, changed, history: [entry,
        ...(publicVersion === 'v2' ? [{ ...entry, version: 'v1', current: false, sections: [] }] : [])] } })
    }
    if (endpoint === 'publish-plans' && request.method() === 'POST') {
      if (pathname.endsWith('/publish')) {
        const key = request.headers()['idempotency-key']
        if (!attemptedKey) {
          attemptedKey = key
          published.hero = structuredClone(bar.hero)
          publicVersion = 'v2'
          return route.abort('connectionreset')
        }
        assert.equal(key, attemptedKey)
        return route.fulfill({ json: { version: 'v2' } })
      }
      assert.deepEqual(request.postDataJSON().sections, ['hero'])
      return route.fulfill({ json: { id: 'plan-id', version: 'v1', sections: ['hero'],
        changes: [{ section: 'hero', before: published.hero.data, after: bar.hero.data }] } })
    }
    if (pathname.endsWith('/publications/v1/restore')) {
      assert.equal(publicVersion, 'v2')
      bar.hero = { ...original.hero, revision: bar.hero.revision + 1 }
      return route.fulfill({ json: Object.values(bar) })
    }
    const previewId = 'c0c76dd5-0509-4638-822b-3885ee31f8fc'
    if (endpoint === 'previews' && request.method() === 'POST') {
      assert.equal(request.headers()['x-booking-csrf'], 'fixture')
      assert.deepEqual(request.postDataJSON().revisions, Object.fromEntries(
        Object.entries(target).map(([key, row]) => [key, row.revision]),
      ))
      return route.fulfill({ status: 201, json: { id: previewId, expiresAt: '2026-12-22T12:15:00Z' } })
    }
    const renderer = process.env.CMS05_RENDERER
    if (endpoint === 'previews' && pathname.endsWith('/page/home')) {
      if (!renderer) return route.fulfill({ contentType: 'text/html', body: '<h1>ПивБар</h1>' })
      const published = await (await fetch(renderer + '/internal/snapshot/bar')).json()
      const response = await fetch(renderer + '/internal/render/bar/home', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ published, draft: Object.fromEntries(
          Object.entries(target).map(([key, row]) => [key, row.data]),
        ), prefix: prefix + '/' + id + '/previews/' + previewId }),
      })
      assert.equal(response.status, 200)
      return route.fulfill({ contentType: 'text/html', body: await response.text() })
    }
    if (renderer && endpoint === 'previews' && pathname.includes('/assets/')) {
      const file = pathname.split('/').at(-1)
      const resource = file === 'site.css' || file === 'layout.css' ? '/' + file
        : file.endsWith('.font') || file === 'fonts.css' ? '/assets/' + file : '/internal/media/bar/v1/' + file
      const response = await fetch(renderer + resource)
      return route.fulfill({
        status: response.status, contentType: response.headers.get('content-type') ?? undefined,
        body: Buffer.from(await response.arrayBuffer()),
      })
    }
    return route.fulfill({ status: 404 })
  })

  await nav.getByRole('button', { name: 'Контент' }).click()
  const name = page.getByRole('textbox', { name: 'Название заведения' })
  const kind = page.getByRole('textbox', { name: 'Подзаголовок' })
  await name.waitFor()
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const tab of ['Страницы', 'Меню', 'Разделы', 'Контакты', 'Акции', 'Мероприятия', 'Галерея', 'Медиатека']) {
      await page.getByRole('button', { name: tab, exact: true }).click()
      const layout = await page.locator('.cms-editor-toolbar').evaluate(toolbar => {
        const [draft, publication] = Array.from(toolbar.children, element => element.getBoundingClientRect())
        const workspace = toolbar.closest('.cms-work')
        return { sideBySide: draft.right + 8 <= publication.left, stacked: draft.bottom + 8 <= publication.top,
          overflow: workspace.scrollWidth > workspace.clientWidth + 1 }
      })
      assert.ok(width === 1440 ? layout.sideBySide : layout.stacked, `Groups overlap at ${tab}, ${width}px`)
      assert.equal(layout.overflow, false, `Content overflows at ${tab}, ${width}px`)
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByRole('button', { name: 'Страницы', exact: true }).click()

  await page.getByRole('button', { name: /^Главная/ }).click()
  await screenshot('pages')
  await kind.fill('Правка, которую отменим')
  await page.getByRole('button', { name: 'Отменить несохранённое' }).click()
  assert.equal(await kind.inputValue(), 'Вечера в хорошей компании')
  assert.equal(writes, 0)
  await page.getByRole('button', { name: 'Разделы', exact: true }).click()
  await screenshot('sections')
  await page.getByRole('button', { name: 'Контакты', exact: true }).click()
  await screenshot('contacts')
  await page.getByRole('textbox', { name: 'Адрес' }).fill('Синтетический адрес, 26')
  await page.getByRole('button', { name: 'Сохранить сейчас' }).click()
  await page.getByRole('status').filter({ hasText: 'Сохранено в' }).waitFor()
  assert.equal(bar.contacts.data.address, 'Синтетический адрес, 26')
  await page.getByRole('button', { name: 'Страницы', exact: true }).click()
  await kind.fill('Вечера и ужины')
  await page.getByRole('status').filter({ hasText: 'Сохранено в' }).waitFor({ timeout: 10_000 })
  assert.equal(bar.hero.data.kind, 'Вечера и ужины')
  concurrent = true
  await kind.fill('Мой подзаголовок')
  await page.getByRole('button', { name: 'Сохранить сейчас' }).click()
  await page.getByText('Последнее сохранение · Алексей', { exact: false }).waitFor()
  await screenshot('conflict')
  await page.getByRole('radio', { name: 'Мой вариант' }).check()
  await page.getByRole('button', { name: 'Сохранить выбранный вариант' }).click()
  await page.getByRole('status').filter({ hasText: 'Сохранено в' }).waitFor()
  assert.equal(bar.hero.data.kind, 'Мой подзаголовок')
  const selector = page.getByRole('combobox', { name: 'Сайт' })
  await selector.selectOption('restaurant')
  await name.waitFor()
  assert.equal(await name.inputValue(), 'Пицца Паста Гриль')
  await selector.selectOption('beer-bar')
  await kind.waitFor()
  assert.equal(await kind.inputValue(), 'Мой подзаголовок')
  assert.equal(writes, 4)
  await page.getByRole('button', { name: 'Предпросмотр' }).click()
  await page.frameLocator('iframe[title="Предпросмотр страницы"]').getByRole('heading', { name: 'ПивБар' }).waitFor()
  if (process.env.CMS05_RENDERER) {
    const hero = page.frameLocator('iframe[title="Предпросмотр страницы"]').locator('.opening .window img')
    await hero.evaluate(image => image.decode())
  }
  await page.getByRole('combobox', { name: 'Ширина' }).selectOption('tablet')
  assert.equal(await page.locator('iframe.cms-preview-tablet').count(), 1)
  await screenshot('preview')
  await page.getByRole('button', { name: 'Вернуться к редактору' }).click()
  await page.getByRole('button', { name: 'Меню', exact: true }).click()
  await page.getByText('Пробная позиция', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Создать категорию' }).click()
  const category = page.getByRole('dialog', { name: 'Новая категория' })
  await category.getByRole('textbox', { name: 'Название', exact: true }).fill('Сезонное')
  await category.getByRole('button', { name: 'Применить к черновику' }).click()
  await page.getByRole('button', { name: 'Новая позиция' }).click()
  const item = page.getByRole('dialog', { name: 'Новая позиция' })
  await item.getByRole('textbox', { name: 'Название', exact: true }).fill('Тестовое блюдо')
  await item.getByLabel('Цена, ₽').fill('240,55')
  await item.getByRole('button', { name: 'Применить к черновику' }).click()
  await page.getByRole('button', { name: 'Сохранить сейчас' }).click()
  await page.getByRole('status').filter({ hasText: 'Сохранено в' }).waitFor()
  const saved = bar.menuCatalog.data.categories.find(category => category.name === 'Сезонное')
  assert.equal(saved.items[0].title, 'Тестовое блюдо')
  assert.equal(saved.items[0].variants[0].amountMinor, 24055)
  await page.getByLabel('Выбрать: Тестовое блюдо').check()
  await page.getByRole('button', { name: 'В стоп-лист', exact: true }).click()
  await page.getByRole('combobox', { name: 'Статус', exact: true }).selectOption('unavailable')
  await page.getByText('Тестовое блюдо', { exact: true }).waitFor()
  await page.setViewportSize({ width: 1024, height: 768 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', { name: 'Сохранить сейчас' }).click()
  await page.getByRole('status').filter({ hasText: 'Сохранено в' }).waitFor()
  assert.equal(bar.menuCatalog.data.categories.find(category => category.name === 'Сезонное').items[0].available, false)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByRole('button', { name: 'Пивная карта', exact: true }).click()
  assert.equal(await page.getByText('Пробная позиция', { exact: true }).count(), 0)
  await selector.selectOption('restaurant')
  await page.getByRole('button', { name: 'Меню', exact: true }).click()
  await page.getByRole('button', { name: 'Винная карта', exact: true }).waitFor()
  await selector.selectOption('beer-bar')
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click()
  const publishing = page.getByRole('dialog', { name: 'Публикация сайта' })
  await publishing.getByRole('button', { name: 'Проверить изменения' }).click()
  await publishing.getByText('Вечера в хорошей компании → Мой подзаголовок').waitFor()
  await publishing.getByRole('button', { name: 'Подтвердить публикацию' }).click()
  await publishing.getByRole('alert').waitFor()
  await publishing.getByRole('button', { name: 'Подтвердить публикацию' }).click()
  await page.getByText('Сайт опубликован.').waitFor()
  assert.equal(published.hero.data.kind, 'Мой подзаголовок')
  assert.equal(published.contacts.data.address, 'Примерная улица, 12')
  await page.getByRole('button', { name: 'История публикаций' }).click()
  const history = page.getByRole('dialog', { name: 'История публикаций' })
  await history.getByRole('listitem').filter({ hasText: 'Версия v1' })
    .getByRole('button', { name: 'Восстановить в черновик' }).click()
  await history.getByRole('button', { name: 'Подтвердить восстановление' }).click()
  await page.getByText('Версия восстановлена в черновик.').waitFor()
  assert.equal(await kind.inputValue(), 'Вечера в хорошей компании')
  assert.equal(published.hero.data.kind, 'Мой подзаголовок')
  await page.getByRole('button', { name: 'Медиатека', exact: true }).click()
  await page.locator('input[type=file]').setInputFiles({ name: 'gallery.png', mimeType: 'image/png', buffer: image })
  await page.getByText('gallery.png', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Сведения', exact: true }).click()
  await page.getByText('Черновик: gallery', { exact: true }).waitFor()
  await page.getByLabel('Использование').selectOption('used')
  await page.getByText('gallery.png', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Галерея', exact: true }).click()
  await page.getByRole('button', { name: 'Выбрать из медиатеки' }).click()
  await page.getByRole('button', { name: 'gallery.png' }).click()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await page.getByRole('button', { name: 'Сохранить сейчас' }).click()
  await page.getByRole('status').filter({ hasText: 'Сохранено в' }).waitFor()
  assert.equal(JSON.parse(bar.gallery.data.entries)[0].photo, uploadId)
  await page.getByRole('button', { name: 'Акции', exact: true }).click()
  await page.getByLabel('Статус', { exact: true }).selectOption('Запланировано')
  await page.locator('summary').filter({ hasText: 'Скоро · Запланировано' }).waitFor()
  await page.getByLabel('Статус', { exact: true }).selectOption('Завершено')
  assert.equal(await page.locator('summary').filter({ hasText: 'Скоро' }).count(), 0)
  await selector.selectOption('chooser')
  const chooserTitle = page.getByRole('textbox', { name: 'Заголовок', exact: true })
  await chooserTitle.fill('Куда пойдём?')
  await page.getByRole('button', { name: 'Сохранить сейчас' }).click()
  await page.getByRole('status').filter({ hasText: 'Черновик сохранён' }).waitFor()
  await page.getByRole('button', { name: 'Предпросмотр', exact: true }).click()
  await page.frameLocator('iframe[title="Предпросмотр страницы выбора"]').getByRole('heading', { name: 'Куда пойдём?', exact: true }).waitFor()
  await page.getByRole('button', { name: 'Вернуться к редактору', exact: true }).click()
  const checkboxes = page.getByRole('checkbox', { name: 'Показывать карточку' })
  await checkboxes.nth(1).uncheck()
  await page.getByRole('status').filter({ hasText: 'Черновик сохранён' }).waitFor()
  await page.getByRole('button', { name: 'Сравнить и опубликовать' }).click()
  await page.getByRole('button', { name: 'Подтвердить публикацию' }).click()
  await page.getByRole('button', { name: 'История публикаций', exact: true }).click()
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('listitem').filter({ hasText: 'Версия v1' })
    .getByRole('button', { name: 'Восстановить в черновик' }).click()
  await chooserTitle.waitFor()
  assert.equal(await chooserTitle.inputValue(), initialChooser.title)
  assert.equal(chooserPublished.title, 'Куда пойдём?')
}
