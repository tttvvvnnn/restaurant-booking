import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import { CmsMenuEditor, type MenuCategory } from './CmsMenuEditor'
import type { BookingCall } from './bookingApi'
import type { CmsPage, CmsSite, CmsValues } from './cmsApi'
import { useCmsDraft } from './useCmsDraft'
import { CmsPublication } from './CmsPublication'
import { CmsContentEditor, type ContentSection } from './CmsContentEditor'
import { CmsMediaLibrary } from './CmsMediaLibrary'
import { CmsImagePicker } from './CmsImagePicker'
import { CmsExcel, CmsPdf } from './CmsCatalogFiles'
import './cms.css'

type Tab = 'pages' | 'sections' | 'contacts' | 'menus' | ContentSection | 'media'
type MenuPage = Exclude<CmsPage, 'home'>
type PreviewWidth = 'desktop' | 'tablet' | 'mobile'
type Value = CmsValues[string]
type Draft = ReturnType<typeof useCmsDraft>
type Field = [name: string, label: string, length: number, tag?: 'textarea' | 'url' | 'email' | 'tel']

const pages = { home: 'Главная', menu: 'Меню кухни', drinks: 'Карта напитков' } as const
const paths = { home: '/', menu: '/menu', drinks: '/drinks' }
const sections: Record<string, string> = {
  about: 'О нас', kitchen: 'Кухня и напитки', feature: 'Особенности',
  promos: 'Акции', events: 'Мероприятия', gallery: 'Галерея', reserve: 'Бронирование', contacts: 'Контакты',
}
const textBlocks = { hero: 'Первый экран', about: 'О нас', feature: 'Особенности' } as const
const sectionFields: Record<string, Field[]> = {
  hero: [
    ['name', 'Название заведения', 160], ['kind', 'Подзаголовок', 160],
    ['intro', 'Вступительный текст', 2500, 'textarea'], ['heroAlt', 'Текст для изображения', 400],
  ],
  about: [
    ['story', 'Заголовок', 160], ['text', 'Текст раздела', 6000, 'textarea'],
    ['aboutAlt', 'Текст для изображения', 400],
  ],
  feature: [['feature', 'Заголовок', 160], ['detail', 'Текст раздела', 6000, 'textarea']],
  menu: [['menuTitle', 'Заголовок страницы', 160], ['menuNote', 'Примечание', 1000, 'textarea']],
  drinks: [['card', 'Заголовок страницы', 160], ['drinksNote', 'Примечание', 1000, 'textarea']],
  contacts: [
    ['address', 'Адрес', 400], ['phone', 'Телефон', 50, 'tel'], ['email', 'Электронная почта', 254, 'email'],
    ['vk', 'Страница ВКонтакте', 2048, 'url'], ['mapUrl', 'Ссылка на маршрут', 2048, 'url'],
  ],
}
const labels: Record<string, string> = {
  ...sections, menu: pages.menu, drinks: pages.drinks, order: 'Порядок разделов', hours: 'Часы на сайте',
}
const sectionLabel = (key: string, field: string) =>
  sectionFields[key]?.find(([id]) => id === field)?.[1] ?? labels[field] ?? field
const list = (value: Value) => Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
const fieldText = (value: Value) => Array.isArray(value) ? list(value).map(key => sections[key] ?? key).join(' → ')
  : typeof value === 'boolean' ? value ? 'Показывать' : 'Скрыть' : typeof value === 'string' && value || 'Пусто'
const time = (stamp: string) => new Date(stamp).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })

function Fields({ section, draft }: { section: string; draft: Draft }) {
  const values = draft.drafts[section].values
  return <div className="cms-stack">{sectionFields[section].map(([key, label, maxLength, tag]) => {
    const value = typeof values[key] === 'string' ? values[key] : ''
    return <label key={key} className="cms-field">{label}
      {tag === 'textarea'
        ? <textarea maxLength={maxLength} value={value}
          onChange={event => draft.setField(section, key, event.target.value)} />
        : <input type={tag ?? 'text'} maxLength={maxLength} value={value}
          onChange={event => draft.setField(section, key, event.target.value)} />}
    </label>
  })}</div>
}

function Pages({ draft, page, selectPage, block, setBlock, site, request }: {
  site: string; request: BookingCall
  draft: Draft; page: CmsPage; selectPage: (page: CmsPage) => void
  block: keyof typeof textBlocks; setBlock: (block: keyof typeof textBlocks) => void
}) {
  const activeSection = page === 'home' ? block : page
  return <div className="cms-page-grid">
    <section className="desk-card"><h2>Страницы</h2>
      {(Object.keys(pages) as CmsPage[]).map(id => <button key={id} className="cms-page-row"
        aria-current={page === id ? 'page' : undefined} onClick={() => selectPage(id)}>
        {pages[id]}<small>{paths[id]}</small>
      </button>)}
    </section>
    <section className="desk-card">
      <h2>{pages[page]}{page === 'home' && ' · ' + textBlocks[block]}</h2>
      {page === 'home' ? <div className="cms-tabs" aria-label="Текстовые блоки">
        {(Object.keys(textBlocks) as (keyof typeof textBlocks)[]).map(id => <button key={id}
          aria-pressed={block === id} onClick={() => setBlock(id)}>{textBlocks[id]}</button>)}
      </div> : <label className="cms-page-visible">
        <input type="checkbox" checked={draft.drafts.structure.values[page] === true}
          onChange={event => draft.setField('structure', page, event.target.checked)} /> Показывать страницу в навигации
      </label>}
      <Fields section={activeSection} draft={draft} />
      {page === 'home' && <CmsImagePicker key={block} site={site} request={request} onSelect={ids => {
        const field = { hero: 'hero', about: 'aboutPhoto', feature: 'featurePhoto' }[block]
        draft.setField(block, field, ids[0])
      }} />}
    </section>
  </div>
}

function Structure({ draft }: { draft: Draft }) {
  const values = draft.drafts.structure.values
  const order = list(values.order)
  function move(index: number, offset: number) {
    const changed = [...order]
    const destination = index + offset
    ;[changed[index], changed[destination]] = [changed[destination], changed[index]]
    draft.setField('structure', 'order', changed)
  }
  return <section className="desk-card"><h2>Порядок на главной</h2>
    <div className="cms-section-row"><strong>Первый экран</strong><span>Закреплён</span></div>
    {order.map((key, index) => <div key={key} className="cms-section-row">
      <strong>{sections[key]}</strong>
      {key === 'contacts' ? <span>Закреплены</span> : <>
        <label><input type="checkbox" checked={values[key] === true}
          onChange={event => draft.setField('structure', key, event.target.checked)} /> Показывать</label>
        <div className="cms-actions">
          <button className="secondary" disabled={index === 0} title="Выше" aria-label={'Выше: ' + sections[key]}
            onClick={() => move(index, -1)}><ArrowUp size={15} /></button>
          <button className="secondary" disabled={index >= order.length - 2} title="Ниже" aria-label={'Ниже: ' + sections[key]}
            onClick={() => move(index, 1)}><ArrowDown size={15} /></button>
        </div>
      </>}
    </div>)}
  </section>
}

function Contacts({ draft }: { draft: Draft }) {
  const hours = list(draft.drafts.contacts.values.hours)
  const updateHours = (values: string[]) => draft.setField('contacts', 'hours', values)
  return <div className="cms-columns">
    <section className="desk-card"><h2>Контакты и ссылки</h2><Fields section="contacts" draft={draft} /></section>
    <section className="desk-card"><h2>Часы на сайте</h2><div className="cms-stack">
      <p>Отображаются на сайте. График бронирования настраивается отдельно.</p>
      {hours.map((value, index) => <div key={index} className="cms-actions">
        <input aria-label={'Строка графика ' + (index + 1)} maxLength={160} value={value}
          onChange={event => updateHours(hours.map((line, n) => n === index ? event.target.value : line))} />
        <button className="secondary" aria-label={'Удалить строку ' + (index + 1)}
          onClick={() => updateHours(hours.filter((_, n) => n !== index))}><X size={15} /></button>
      </div>)}
      <div><button className="secondary" disabled={hours.length >= 14} onClick={() => updateHours([...hours, ''])}>
        <Plus size={15} />Добавить строку
      </button></div>
    </div></section>
  </div>
}

const catalogKeys = { menu: 'menuCatalog', drinks: 'drinksCatalog' } as const
const categoriesFrom = (value: Value): MenuCategory[] => Array.isArray(value) ? value as MenuCategory[] : []
const price = new Intl.NumberFormat('ru', { style: 'currency', currency: 'RUB' })
const menuTitle = (draft: Draft, page: MenuPage) => {
  const title = draft.drafts[page]?.values[page === 'menu' ? 'menuTitle' : 'card']
  return typeof title === 'string' && title.trim() ? title : pages[page]
}

function Menus({ draft, page, select, onEditingChange, site, request }: {
  site: string; request: BookingCall
  draft: Draft; page: MenuPage; select: (page: MenuPage) => void; onEditingChange: (editing: boolean) => void
}) {
  const key = catalogKeys[page]
  const catalog = draft.drafts[key]?.values
  if (!catalog) return <div className="cms-notice" role="status">
    Каталог пока недоступен. Сохраните текущие правки и повторите загрузку.
    <button className="secondary" disabled={draft.busy || draft.dirty} onClick={draft.retryLoad}>Повторить загрузку</button>
  </div>
  return <>
    <div className="cms-menu-kinds" aria-label="Виды меню">
      {(['menu', 'drinks'] as const).map(id => <button key={id} className="secondary"
        aria-pressed={page === id} onClick={() => select(id)}>{menuTitle(draft, id)}</button>)}
    </div>
    <CmsPdf key={page} site={site} request={request}
      value={draft.drafts[page]?.values[page === 'menu' ? 'pdf' : 'drinksPdf'] as string | undefined}
      onChange={value => draft.setField(page, page === 'menu' ? 'pdf' : 'drinksPdf', value)} />
    <CmsExcel key={"excel-" + key} site={site} catalog={key} request={request}
      locked={draft.dirty || draft.busy || Boolean(draft.conflict)} onApply={draft.acceptImported} />
    <CmsMenuEditor key={key} media={{ site, request }} value={categoriesFrom(catalog.categories)} photos={list(catalog.photos)}
      disabled={draft.busy} onEditingChange={onEditingChange} onChange={value => draft.setField(key, 'categories', value as Value)} />
  </>
}

function CatalogSummary({ value }: { value: Value }) {
  const categories = categoriesFrom(value)
  return <details>
    <summary>Категорий: {categories.length}. Позиций: {categories.reduce((count, category) => count + category.items.length, 0)}</summary>
    <ul>{categories.map(category => <li key={category.id}>{category.name}{!category.visible && ' · скрыта'}
      <ul>{category.items.map(item => <li key={item.id}>
        {item.title}{!item.visible ? ' · скрыта' : !item.available ? ' · стоп-лист' : ''}
        {item.description && <div>{item.description}</div>}
        {item.composition && <div>{item.composition}</div>}
        <ul>{item.variants.map(variant => <li key={variant.id}>
          {[variant.size, variant.unit, variant.amountMinor === null ? 'Без цены' : price.format(variant.amountMinor / 100)]
            .filter(Boolean).join(' ')}{!variant.available && ' · нет в наличии'}
        </li>)}</ul>
      </li>)}</ul>
    </li>)}</ul>
  </details>
}

function Conflict({ draft, onEditingChange }: { draft: Draft; onEditingChange: (editing: boolean) => void }) {
  const conflict = draft.conflict!
  const [choices, setChoices] = useState<Record<string, 'local' | 'server'>>({})
  const local = draft.drafts[conflict.current.key]
  const [comparing, setComparing] = useState(true)
  return <>
    <p className="cms-notice" role="alert">Раздел изменился после загрузки. Выберите значение каждого поля.
      Ваши остальные правки остаются в редакторе.</p>
    {!comparing ? <button className="secondary" onClick={() => setComparing(true)}>Сравнить изменения</button>
      : <section className="desk-card cms-stack">
        {conflict.fields.map(field => <fieldset key={field} className="cms-compare">
          <legend>{field === 'categories' ? 'Категории и позиции меню' : sectionLabel(conflict.current.key, field)}</legend>
          <div className="cms-columns">
            {(['local', 'server'] as const).map(choice => <label key={choice}>
              <span><input type="radio" name={'cms-' + field} checked={choices[field] === choice}
                onChange={() => setChoices(values => ({ ...values, [field]: choice }))} />
                {choice === 'local' ? 'Мой вариант' : 'Последнее сохранение'}</span>
              {field === 'categories'
                  ? <CatalogSummary value={(choice === 'local' ? local.values : conflict.current.data)[field]} />
                  : <p>{fieldText((choice === 'local' ? local.values : conflict.current.data)[field])}</p>}
            </label>)}
          </div>
        </fieldset>)}
        {conflict.current.updatedAt && <p>Последнее сохранение · {conflict.current.updatedBy}, {time(conflict.current.updatedAt)}</p>}
        <div className="cms-actions">
          <button className="primary" disabled={!conflict.fields.every(field => choices[field])}
            onClick={() => draft.resolveConflict(choices)}>Сохранить выбранный вариант</button>
          <button className="secondary" onClick={() => setComparing(false)}>Вернуться к редактированию</button>
        </div>
      </section>}
    {!comparing && <div className="desk-card cms-stack cms-conflict-edit">
      <p>Продолжайте редактировать. Для сохранения потребуется сравнить изменённые поля.</p>
      {conflict.current.key === 'structure' ? <Structure draft={draft} />
        : conflict.current.key === 'contacts' ? <Contacts draft={draft} />
          : conflict.current.key === 'menuCatalog' || conflict.current.key === 'drinksCatalog'
            ? <CmsMenuEditor value={categoriesFrom(local.values.categories)} photos={list(local.values.photos)}
              onEditingChange={onEditingChange} onChange={value => draft.setField(conflict.current.key, 'categories', value as Value)} />
            : <Fields section={conflict.current.key} draft={draft} />}
    </div>}
  </>
}

function Preview({ draft, site, page, select, version }: {
  draft: Draft; site: CmsSite; page: CmsPage; select: (page: CmsPage) => void; version?: string
}) {
  const [width, setWidth] = useState<PreviewWidth>('desktop')
  const [expired, setExpired] = useState(false)
  const current = draft.preview!
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, Date.parse(current.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [current.expiresAt])
  return <>
    <div className="page-heading"><div><h1>{version ? 'Предпросмотр версии ' + version : 'Предпросмотр черновика'}</h1><p>{site.name} · {pages[page]}</p></div>
      <button className="secondary" onClick={() => { select(page); draft.resetPreview() }}>Вернуться к редактору</button>
    </div>
    <p className="cms-notice">Черновик доступен администраторам. Отправка формы бронирования отключена.</p>
    {expired ? <p className="cms-notice" role="status">Предпросмотр истёк. Вернитесь к редактору и откройте его снова.</p>
      : <section className="desk-card cms-preview">
      <div className="cms-preview-controls">
        <label>Страница <select value={page} onChange={event => select(event.target.value as CmsPage)}>
          {Object.entries(pages).map(([id, title]) => <option value={id} key={id}>{title}</option>)}
        </select></label>
        <label>Ширина <select value={width} onChange={event => setWidth(event.target.value as PreviewWidth)}>
          <option value="desktop">Компьютер</option><option value="tablet">Планшет</option><option value="mobile">Телефон</option>
        </select></label>
      </div>
      <iframe title="Предпросмотр страницы" className={width === 'mobile' ? 'cms-preview-narrow' : width === 'tablet' ? 'cms-preview-tablet' : undefined}
        src={draft.previewPage(current, page)} sandbox="allow-same-origin" referrerPolicy="no-referrer" />
    </section>}
  </>
}

export function CmsWorkspace({ site, request }: { site: CmsSite; request: BookingCall }) {
  const [editing, setEditing] = useState(false)
  const draft = useCmsDraft(site.id, request, editing)
  const [tab, selectTab] = useState<Tab>('pages')
  const [page, selectPage] = useState<CmsPage>('home')
  const [block, setBlock] = useState<keyof typeof textBlocks>('hero')
  const [version, setVersion] = useState<string>()
  const [unpublished, setUnpublished] = useState<string[]>([])
  const [publishedEntries, setPublishedEntries] = useState<Record<string, string[]>>({})
  const changedSection = tab === 'menus' ? catalogKeys[page === 'drinks' ? 'drinks' : 'menu']
    : tab === 'promos' || tab === 'events' || tab === 'gallery' ? tab
    : tab === 'sections' ? 'structure' : tab === 'contacts' ? 'contacts' : page === 'home' ? block : page
  const revisionKey = Object.values(draft.drafts).map(({ base }) => base.key + ':' + base.revision).join(',')
  const last = Object.values(draft.drafts).map(({ base }) => base)
    .filter(base => base.updatedAt).sort((a, b) => Date.parse(b.updatedAt!) - Date.parse(a.updatedAt!))[0]
  const label = draft.conflict ? 'Требуется выбор' : draft.busy ? 'Сохраняем…'
    : !draft.online ? 'Связь потеряна' : draft.failure ? 'Не сохранено' : draft.dirty ? 'Изменения ожидают сохранения'
      : last?.updatedAt ? 'Сохранено в ' + time(last.updatedAt) : 'Черновик открыт'
  const locked = !draft.ready || draft.busy || editing || Boolean(draft.conflict || draft.failure?.blocked) || !draft.online
  if (draft.preview) return <div className="cms-work"><Preview key={draft.preview.id} draft={draft} site={site} page={page} select={selectPage} version={version} /></div>

  return <div className="cms-work">
    <div className="page-heading"><div><h1>Контент сайта</h1><p>{site.name}</p></div></div>
    <div className="cms-editor-toolbar">
      <section className="cms-editor-group" aria-label="Черновик">
        <strong>Черновик</strong>
        {draft.ready && <span className={'cms-status' + (draft.failure || draft.conflict || !draft.online ? ' cms-warning' : '')}
          role="status">{label}</span>}
        <small>Правки в черновике видны в редакторе и предпросмотре.</small>
        <div className="cms-actions">
        <button className="secondary" disabled={locked} onClick={() => { setVersion(undefined); void draft.flush(true) }}>Предпросмотр</button>
        {draft.canDiscard && <button className="secondary" onClick={draft.discardLocalChanges}>
          Отменить несохранённое
        </button>}
        <button className="primary" disabled={locked || !draft.dirty && !draft.failure}
          onClick={() => void draft.flush()}>Сохранить сейчас</button>
        </div>
        {last?.updatedAt && <details className="cms-editor-details"><summary>Сведения о сохранении</summary>
          <small>{time(last.updatedAt)}{last.updatedBy && ' · ' + last.updatedBy}</small>
        </details>}
      </section>
      <CmsPublication request={request} site={site} active={changedSection} locked={locked} dirty={draft.dirty}
          ready={draft.ready} revisionKey={revisionKey} flush={draft.flush} onChanged={setUnpublished} onPublishedEntries={setPublishedEntries} restore={draft.acceptRestore}
          preview={(value, historicalVersion) => { setVersion(historicalVersion); draft.showPreview(value) }} />
    </div>
    {draft.loadError && <div className="cms-notice" role="alert">
      {draft.loadError} <button className="secondary" onClick={draft.retryLoad}>Повторить</button>
    </div>}
    {!draft.ready && !draft.loadError && <p role="status">Загружаем контент…</p>}
    {draft.ready && <>
      <div className="cms-tabs" aria-label="Вкладки контента">
        {([['pages', 'Страницы'], ['menus', 'Меню'], ['sections', 'Разделы'], ['contacts', 'Контакты'], ['promos', 'Акции'], ['events', 'Мероприятия'], ['gallery', 'Галерея'], ['media', 'Медиатека']] as const).map(([key, name]) =>
          <button key={key} aria-pressed={tab === key} onClick={() => { selectTab(key); if (key === 'menus' && page === 'home') selectPage('menu') }}>{name}</button>)}
      </div>
      {unpublished.includes(changedSection) && <p className="cms-status">В этом разделе есть неопубликованные изменения</p>}
      {!draft.online && <p className="cms-notice" role="alert">Связь потеряна. Правки остаются в открытой вкладке.</p>}
      {draft.failure && <p className="cms-notice" role="alert">{draft.failure.message}</p>}
      {draft.previewError && <p className="cms-notice" role="alert">{draft.previewError}</p>}
      {draft.conflict ? <Conflict key={draft.conflict.current.key + ':' + draft.conflict.current.revision} draft={draft} onEditingChange={setEditing} />
        : tab === 'pages' ? <Pages site={site.id} request={request} draft={draft} page={page} selectPage={selectPage} block={block} setBlock={setBlock} />
          : tab === 'menus' ? <Menus site={site.id} request={request} draft={draft} page={page === 'drinks' ? 'drinks' : 'menu'} select={selectPage} onEditingChange={setEditing} />
            : tab === 'sections' ? <Structure draft={draft} /> : tab === 'contacts' ? <Contacts draft={draft} /> : tab === 'media' ? <CmsMediaLibrary key={site.id} site={site.id} request={request} /> : <CmsContentEditor key={tab} draft={draft} section={tab} site={site.id} request={request} zone={site.timezone} publishedIds={publishedEntries[tab]} />}
    </>}
  </div>
}
