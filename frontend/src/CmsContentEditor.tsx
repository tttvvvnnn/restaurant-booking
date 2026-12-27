import { useState } from 'react'
import { CmsImagePicker } from './CmsImagePicker'
import type { BookingCall } from './bookingApi'
import type { useCmsDraft } from './useCmsDraft'

export type ContentSection = 'promos' | 'events' | 'gallery'
type Draft = ReturnType<typeof useCmsDraft>
type Entry = {
  id: string
  title?: string
  date?: string
  summary?: string
  detail?: string
  conditions?: string
  price?: string
  photo?: string
  alt?: string
  caption?: string
  visible?: boolean
  archived?: boolean
  startsAt?: string | null
  endsAt?: string | null
}

const statuses = ['Черновик', 'Запланировано', 'Активно', 'Завершено', 'Скрыто', 'Архив'] as const

function entryStatus(entry: Entry, draftOnly: boolean, now: number) {
  if (entry.archived) return 'Архив'
  if (draftOnly) return 'Черновик'
  if (entry.visible === false) return 'Скрыто'
  if (entry.startsAt && Date.parse(entry.startsAt) > now) return 'Запланировано'
  if (entry.endsAt && Date.parse(entry.endsAt) <= now) return 'Завершено'
  return 'Активно'
}

const fields = [
  ['title', 'Название', 160], ['date', 'Подпись даты', 400], ['summary', 'Краткое описание', 6000],
  ['detail', 'Полное описание', 6000], ['conditions', 'Условия', 6000],
] as const

function wallTime(instant: Date, zone: string) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map(part => [part.type, part.value]))
  return values.year + '-' + values.month + '-' + values.day + 'T' + values.hour + ':' + values.minute
}

function scheduledTime(value: string, zone: string) {
  const wall = Date.parse(value + 'Z')
  const candidates = [-86400000, 0, 86400000].map(offset => {
    const probe = wall + offset
    return wall + probe - Date.parse(wallTime(new Date(probe), zone) + 'Z')
  })
  const instant = candidates.filter(stamp => wallTime(new Date(stamp), zone) === value).sort((a, b) => a - b)[0]
  return instant === undefined ? undefined : new Date(instant).toISOString()
}

export function CmsContentEditor({ draft, section, site, request, zone, publishedIds }: {
  draft: Draft; section: ContentSection; site: string; request: BookingCall; zone: string; publishedIds?: string[]
}) {
  const [query, setQuery] = useState('')
  const [archive, setArchive] = useState(false)
  const [status, setStatus] = useState('')
  const [dragged, setDragged] = useState<string>()
  const gallery = section === 'gallery'
  const value = draft.drafts[section]?.values.entries
  if (typeof value !== 'string') return <p role="status">Раздел пока недоступен.</p>
  const entries = JSON.parse(value) as Entry[]
  const save = (next: Entry[]) => draft.setField(section, 'entries', JSON.stringify(next))
  const edit = (id: string, patch: Partial<Entry>) =>
    save(entries.map(entry => entry.id === id ? { ...entry, ...patch } : entry))
  const move = (id: string, index: number) => {
    const entry = entries.find(item => item.id === id)
    if (!entry || index < 0 || index >= entries.length) return
    const next = entries.filter(item => item.id !== id)
    next.splice(index, 0, entry)
    save(next)
  }
  const photos = draft.drafts.menuCatalog?.values.photos
  const photoKeys = Array.isArray(photos) ? photos.filter((photo): photo is string => typeof photo === 'string') : []
  const saved = JSON.parse(String(draft.drafts[section]?.base.data.entries ?? "[]")) as Entry[]
  const now = Date.now()
  const statusOf = (entry: Entry) => entryStatus(entry, !(publishedIds?.includes(entry.id) ?? saved.some(item => item.id === entry.id)), now)
  const filtered = entries.filter(entry => Boolean(entry.archived) === archive &&
    (!status || statusOf(entry) === status) &&
    (entry.title ?? entry.caption ?? entry.alt ?? '').toLocaleLowerCase().includes(query.toLocaleLowerCase()))

  return <section className="cms-panel">
    <div className="cms-actions cms-filters">
      <label>Поиск <input value={query} onChange={event => setQuery(event.target.value)} /></label>
      {!gallery && !archive && <label>Статус <select aria-label="Статус" value={status} onChange={event => setStatus(event.target.value)}>
        <option value="">Все статусы</option>
        {statuses.filter(value => value !== "Архив").map(value => <option key={value}>{value}</option>)}
      </select></label>}
      {!gallery && <button className="secondary" aria-pressed={archive} onClick={() => { setArchive(!archive); setStatus('') }}>Архив</button>}
      {!archive && !gallery && <button className="primary" onClick={() => save([...entries, {
        id: crypto.randomUUID(), title: section === 'promos' ? 'Новая акция' : 'Новое мероприятие',
        date: '', summary: '', detail: '', visible: false,
      }])}>{section === 'promos' ? 'Новая акция' : 'Новое мероприятие'}</button>}
      {gallery && <CmsImagePicker site={site} request={request} multiple onSelect={ids => save([
        ...entries, ...ids.map(photo => ({ id: crypto.randomUUID(), photo, alt: "" })),
      ])} />}
      {gallery && <label>Добавить фотографию <select value="" onChange={event => {
        if (event.target.value) save([...entries, { id: crypto.randomUUID(), photo: event.target.value, alt: '' }])
      }}><option value="">Выберите фотографию</option>{photoKeys.map(photo => <option key={photo}>{photo}</option>)}</select></label>}
    </div>
    {filtered.map(entry => {
      const index = entries.indexOf(entry)
      return <details className="cms-panel" key={entry.id} onDragOver={event => {
        if (gallery && dragged) event.preventDefault()
      }} onDrop={event => {
        event.preventDefault()
        if (dragged) move(dragged, index)
        setDragged(undefined)
      }}>
        <summary draggable={gallery} onDragStart={event => {
          if (!gallery) return
          event.dataTransfer.setData('text/plain', entry.id)
          setDragged(entry.id)
        }} onDragEnd={() => setDragged(undefined)}>
          {entry.title || entry.caption || entry.alt || entry.photo}
          {!gallery && <small> · {statusOf(entry)}</small>}
        </summary>
        <div className="cms-actions">
          <button className="secondary" disabled={index === 0} onClick={() => move(entry.id, index - 1)}>↑ Вверх</button>
          <button className="secondary" disabled={index === entries.length - 1} onClick={() => move(entry.id, index + 1)}>↓ Вниз</button>
          <label><input type="checkbox" checked={entry.visible !== false}
            onChange={event => edit(entry.id, { visible: event.target.checked })} /> Показывать</label>
        </div>
        {gallery ? <>
          {entry.photo && /^[a-f0-9]{64}$/.test(entry.photo) && <a target="_blank" rel="noreferrer"
            href={'/api/v1/cms/sites/' + encodeURIComponent(site) + '/media/' + entry.photo + '/image'}>
            <img src={'/api/v1/cms/sites/' + encodeURIComponent(site) + '/media/' + entry.photo + '/thumb'}
              width={160} alt={entry.alt ?? ''} loading="lazy" />
            Увеличить
          </a>}
          <label>Подпись <input value={entry.caption ?? ''} maxLength={400} onChange={event => edit(entry.id, { caption: event.target.value })} /></label>
          <label>Alt-текст <input value={entry.alt ?? ''} maxLength={400} onChange={event => edit(entry.id, { alt: event.target.value })} /></label>
        </> : <>
          {fields.map(([key, label, limit]) => <label key={key}>{label}
            <input maxLength={limit} value={entry[key] ?? ''} onChange={event => edit(entry.id, { [key]: event.target.value })} />
          </label>)}
          <label>Фотография <select value={entry.photo ?? ''} onChange={event => edit(entry.id, { photo: event.target.value || undefined })}>
            <option value="">Без фотографии</option>
            {[...new Set([...photoKeys, ...(entry.photo ? [entry.photo] : [])])].map(photo => <option key={photo}>{photo}</option>)}
          </select></label>
          <CmsImagePicker site={site} request={request} onSelect={ids => edit(entry.id, { photo: ids[0] })} />
          {section === 'events' && <label>Стоимость <input value={entry.price ?? ''} maxLength={400}
            onChange={event => edit(entry.id, { price: event.target.value })} /></label>}
          {(['startsAt', 'endsAt'] as const).map(key => <label key={key}>{(key === 'startsAt' ? 'Начало' : 'Окончание') + ' (' + zone + ')'}
            <input type="datetime-local" value={entry[key] ? wallTime(new Date(entry[key]), zone) : ''} onChange={event => {
              const time = event.target.value
              const stamp = time ? scheduledTime(time, zone) : null
              event.target.setCustomValidity(stamp === undefined ? 'Это время отсутствует в часовом поясе заведения.' : '')
              if (stamp === undefined) event.target.reportValidity()
              else edit(entry.id, { [key]: stamp })
            }} />
          </label>)}
          <button className="secondary" onClick={() => save([...entries, { ...entry, id: crypto.randomUUID(), visible: false }])}>Дублировать</button>
          <button className="secondary" onClick={() => edit(entry.id, { archived: !archive })}>{archive ? 'Вернуть из архива' : 'Архивировать'}</button>
        </>}
        <button className="secondary" onClick={() => {
          if (window.confirm(gallery ? 'Убрать фотографию из галереи?' : 'Удалить запись?')) {
            save(entries.filter(item => item.id !== entry.id))
          }
        }}>{gallery ? 'Убрать из галереи' : 'Удалить'}</button>
      </details>
    })}
  </section>
}
