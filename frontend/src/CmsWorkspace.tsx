import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import type { BookingCall } from './bookingApi'
import type { CmsPage, CmsSite, CmsValues } from './cmsApi'
import { useCmsDraft } from './useCmsDraft'
import './cms.css'

type Tab = 'pages' | 'sections' | 'contacts'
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
const list = (value: Value) => Array.isArray(value) ? value : []
const fieldText = (value: Value) => Array.isArray(value) ? value.map(key => sections[key] ?? key).join(' → ')
  : typeof value === 'boolean' ? value ? 'Показывать' : 'Скрыть' : value || 'Пусто'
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

function Pages({ draft, page, selectPage }: {
  draft: Draft; page: CmsPage; selectPage: (page: CmsPage) => void
}) {
  const [block, setBlock] = useState<keyof typeof textBlocks>('hero')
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

function Conflict({ draft }: { draft: Draft }) {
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
          <legend>{sectionLabel(conflict.current.key, field)}</legend>
          <div className="cms-columns">
            {(['local', 'server'] as const).map(choice => <label key={choice}>
              <span><input type="radio" name={'cms-' + field} checked={choices[field] === choice}
                onChange={() => setChoices(values => ({ ...values, [field]: choice }))} />
                {choice === 'local' ? 'Мой вариант' : 'Последнее сохранение'}</span>
              <p>{fieldText((choice === 'local' ? local.values : conflict.current.data)[field])}</p>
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
      <p>Продолжайте править текст. Для сохранения потребуется сравнить изменённые поля.</p>
      {conflict.current.key === 'structure' ? <Structure draft={draft} />
        : conflict.current.key === 'contacts' ? <Contacts draft={draft} />
          : <Fields section={conflict.current.key} draft={draft} />}
    </div>}
  </>
}

function Preview({ draft, site, page, select }: {
  draft: Draft; site: CmsSite; page: CmsPage; select: (page: CmsPage) => void
}) {
  const [narrow, setNarrow] = useState(false)
  const [expired, setExpired] = useState(false)
  const current = draft.preview!
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, Date.parse(current.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [current.expiresAt])
  return <>
    <div className="page-heading"><div><h1>Предпросмотр черновика</h1><p>{site.name} · {pages[page]}</p></div>
      <button className="secondary" onClick={draft.resetPreview}>Вернуться к редактору</button>
    </div>
    <p className="cms-notice">Черновик доступен администраторам. Отправка формы бронирования отключена.</p>
    {expired ? <p className="cms-notice" role="status">Предпросмотр истёк. Вернитесь к редактору и откройте его снова.</p>
      : <section className="desk-card cms-preview">
      <div className="cms-preview-controls">
        <label>Страница <select value={page} onChange={event => select(event.target.value as CmsPage)}>
          {Object.entries(pages).map(([id, title]) => <option value={id} key={id}>{title}</option>)}
        </select></label>
        <label>Ширина <select value={narrow ? 'mobile' : 'desktop'} onChange={event => setNarrow(event.target.value === 'mobile')}>
          <option value="desktop">Компьютер</option><option value="mobile">Телефон</option>
        </select></label>
      </div>
      <iframe title="Предпросмотр страницы" className={narrow ? 'cms-preview-narrow' : undefined}
        src={draft.previewPage(current, page)} sandbox="allow-same-origin" referrerPolicy="no-referrer" />
    </section>}
  </>
}

export function CmsWorkspace({ site, request }: { site: CmsSite; request: BookingCall }) {
  const draft = useCmsDraft(site.id, request)
  const [tab, selectTab] = useState<Tab>('pages')
  const [page, selectPage] = useState<CmsPage>('home')
  const last = Object.values(draft.drafts).map(({ base }) => base)
    .filter(base => base.updatedAt).sort((a, b) => Date.parse(b.updatedAt!) - Date.parse(a.updatedAt!))[0]
  const label = draft.conflict ? 'Требуется выбор' : draft.busy ? 'Сохраняем…'
    : !draft.online ? 'Связь потеряна' : draft.failure ? 'Не сохранено' : draft.dirty ? 'Изменения ожидают сохранения'
      : last?.updatedAt ? 'Сохранено в ' + time(last.updatedAt) + ' · ' + last.updatedBy : 'Черновик открыт'
  const locked = !draft.ready || draft.busy || Boolean(draft.conflict || draft.failure?.blocked) || !draft.online
  if (draft.preview) return <div className="cms-work"><Preview draft={draft} site={site} page={page} select={selectPage} /></div>

  return <div className="cms-work">
    <div className="page-heading"><div><h1>Контент сайта</h1><p>{site.name}</p></div>
      <div className="cms-actions">
        {draft.ready && <span className={'cms-status' + (draft.failure || draft.conflict || !draft.online ? ' cms-warning' : '')}
          role="status">{label}</span>}
        <button className="secondary" disabled={locked} onClick={() => void draft.flush(true)}>Предпросмотр</button>
        <button className="primary" disabled={locked || !draft.dirty && !draft.failure}
          onClick={() => void draft.flush()}>Сохранить сейчас</button>
      </div>
    </div>
    {draft.loadError && <div className="cms-notice" role="alert">
      {draft.loadError} <button className="secondary" onClick={draft.retryLoad}>Повторить</button>
    </div>}
    {!draft.ready && !draft.loadError && <p role="status">Загружаем контент…</p>}
    {draft.ready && <>
      <div className="cms-tabs" aria-label="Вкладки контента">
        {([['pages', 'Страницы'], ['sections', 'Разделы'], ['contacts', 'Контакты']] as const).map(([key, name]) =>
          <button key={key} aria-pressed={tab === key} onClick={() => selectTab(key)}>{name}</button>)}
      </div>
      {!draft.online && <p className="cms-notice" role="alert">Связь потеряна. Правки остаются в открытой вкладке.</p>}
      {draft.failure && <p className="cms-notice" role="alert">{draft.failure.message}</p>}
      {draft.previewError && <p className="cms-notice" role="alert">{draft.previewError}</p>}
      {draft.conflict ? <Conflict key={draft.conflict.current.key + ':' + draft.conflict.current.revision} draft={draft} />
        : tab === 'pages' ? <Pages draft={draft} page={page} selectPage={selectPage} />
          : tab === 'sections' ? <Structure draft={draft} /> : <Contacts draft={draft} />}
    </>}
  </div>
}
