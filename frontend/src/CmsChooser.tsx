import { useEffect, useRef, useState } from 'react'
import { BookingApiError, type BookingCall } from './bookingApi'
import { CmsImagePicker } from './CmsImagePicker'
import { CmsMediaLibrary } from './CmsMediaLibrary'
import './cms.css'

type Card = { id: 'bar' | 'italia'; name: string; intro: string; button: string; visible: boolean;
  hero: string; heroScope?: "chooser"; imageWidths: Record<string, number>; logo: string; focus?: { x: number; y: number } }
type Snapshot = { version: string; title: string; subtitle: string; description: string;
  seoTitle: string; seoDescription: string; background?: string; cards: Card[] }
type Draft = { revision: number; snapshot: Snapshot }
const base = '/cms/chooser'
const media = '/cms/sites/chooser/media'
type ChooserImage = { id: string; kind: string; widths: number[] }
type Publication = { snapshot: Snapshot; history: Snapshot[] }
const fields = [
  ['title', 'Заголовок', 160], ['subtitle', 'Подзаголовок', 300], ['description', 'Описание', 2000],
  ['seoTitle', 'SEO title', 160], ['seoDescription', 'SEO description', 320],
] as const

export function CmsChooser({ request }: { request: BookingCall }) {
  const [saved, setSaved] = useState<Draft>()
  const [page, setPage] = useState<Snapshot>()
  const [published, setPublished] = useState<Snapshot>()
  const [panel, setPanel] = useState<'preview' | 'publish' | 'history' | 'media'>()
  const [mobile, setMobile] = useState(false)
  const [history, setHistory] = useState<Snapshot[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState<Draft>()
  const [dragged, setDragged] = useState<Card['id']>()
  const active = useRef(false)
  const dirty = Boolean(saved && page && JSON.stringify(saved.snapshot) !== JSON.stringify(page))
  useEffect(() => {
    const controller = new AbortController()
    request<Draft>(base + '/draft', 'GET', undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setSaved(result)
      setPage(result.snapshot)
    }).catch(() => { if (!controller.signal.aborted) setError('Не удалось открыть страницу выбора.') })
    return () => controller.abort()
  }, [request])

  async function save(candidate: Snapshot, revision: number) {
    if (active.current || conflict) return
    active.current = true
    setBusy(true)
    setError('')
    try {
      const result = await request<Draft>(base + '/draft', 'PATCH', { revision, snapshot: candidate })
      setSaved(result)
      setPage(current => current === candidate ? result.snapshot : current)
    } catch (failure) {
      const detail = failure instanceof BookingApiError ? failure.details : undefined
      if (failure instanceof BookingApiError && failure.status === 409 && detail &&
          typeof detail === 'object' && 'current' in detail) setConflict(detail.current as Draft)
      else setError('Не удалось сохранить черновик.')
    } finally {
      active.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!dirty || !page || !saved || busy || conflict || error) return
    const timeout = window.setTimeout(() => void save(page, saved.revision), 800)
    return () => window.clearTimeout(timeout)
  })

  if (!page || !saved) return error ? <p role="alert">{error}</p> : <p role="status">Загружаем страницу…</p>
  const move = (id: Card['id'], index: number) => {
    const card = page.cards.find(item => item.id === id)
    if (!card || index < 0 || index >= page.cards.length) return
    const cards = page.cards.filter(item => item.id !== id)
    cards.splice(index, 0, card)
    setPage({ ...page, cards })
  }
  const update = (id: Card['id'], changes: Partial<Card>) =>
    setPage({ ...page, cards: page.cards.map(card => card.id === id ? { ...card, ...changes } : card) })
  async function pickCardImage(id: Card['id'], image: string) {
    try {
      const library = await request<ChooserImage[]>(media)
      const entry = library.find(item => item.id === image && item.kind === 'image')
      if (!entry) throw Error('Image missing')
      const width = entry.widths.at(-1) ?? 0
      setPage(current => current && ({
        ...current,
        cards: current.cards.map(card => card.id === id ? {
          ...card, hero: image, heroScope: 'chooser', imageWidths: width > 960 ? { [image]: width } : {},
        } : card),
      }))
    } catch { setError('Не удалось выбрать изображение.') }
  }

  async function upload(file: File) {
    setError('')
    try {
      await request<ChooserImage>(media, 'POST', file, undefined, { 'X-File-Name': encodeURIComponent(file.name) })
    } catch { setError('Не удалось загрузить изображение.') }
  }

  const baseline = published ?? saved.snapshot
  const canPublish = page.cards.some(card => card.visible)
  return <div className="cms-work">
    <div className="page-heading"><h1>Страница выбора заведений</h1></div>
    <div className="cms-editor-toolbar">
      <section className="cms-editor-group" aria-label="Черновик">
      <strong>Черновик</strong>
      <span role="status">{busy ? 'Сохраняем…' : dirty ? 'Есть несохранённые изменения' : 'Черновик сохранён'}</span>
      <div className="cms-actions">
      <button className="secondary" disabled={dirty || busy || Boolean(conflict)} onClick={() => setPanel('preview')}>Предпросмотр</button>
      <button className="secondary" onClick={() => setPanel('media')}>Медиатека</button>
      <button className="primary" disabled={!dirty || busy || Boolean(conflict)}
        onClick={() => void save(page, saved.revision)}>Сохранить сейчас</button>
      </div>
      </section>
      <section className="cms-editor-group" aria-label="Публикация">
      <strong>Публикация</strong>
      <small>Публикация обновит страницу выбора заведений.</small>
      <div className="cms-actions">
      <button className="primary" disabled={busy || dirty || Boolean(conflict)} onClick={() => {
        void request<Publication>(base + '/publication')
          .then(result => { setPublished(result.snapshot); setPanel('publish') })
          .catch(() => setError('Не удалось загрузить опубликованную версию.'))
      }}>Сравнить и опубликовать</button>
      <button className="secondary" disabled={busy || dirty} onClick={() => {
        void request<Publication>(base + '/publication')
          .then(result => { setHistory(result.history); setPanel('history') })
          .catch(() => setError('Не удалось загрузить историю.'))
      }}>История публикаций</button>
      </div>
      </section>
    </div>
    {error && <p role="alert">{error}</p>}
    {conflict && <div role="alert" className="cms-notice">Черновик изменился в другой вкладке.
      <button className="secondary" onClick={() => {
        setPage(conflict.snapshot); setSaved(conflict); setConflict(undefined)
      }}>Загрузить сохранённую версию</button>
    </div>}
    {panel === 'media' ? <section className="desk-card">
      <CmsMediaLibrary site="chooser" request={request} />
      <button className="secondary" onClick={() => setPanel(undefined)}>Вернуться к редактору</button>
    </section> : panel === 'preview' ? <section className="desk-card">
      <div className="cms-actions">
        <button className="secondary" aria-pressed={mobile} onClick={() => setMobile(true)}>Телефон</button>
        <button className="secondary" aria-pressed={!mobile} onClick={() => setMobile(false)}>Компьютер</button>
      </div>
      <iframe title="Предпросмотр страницы выбора" sandbox="allow-same-origin" referrerPolicy="no-referrer"
        src={'/api/v1' + base + '/preview/' + saved.revision}
        style={{ width: mobile ? 'min(390px, 100%)' : '100%', height: '75vh', border: 0 }} />
      <button className="secondary" onClick={() => setPanel(undefined)}>Вернуться к редактору</button>
    </section> : panel === 'history' ? <section className="desk-card">
      <h2>История публикаций</h2>
      <ul>{history.map(version => <li key={version.version}>Версия {version.version} · {version.title}
        <button className="secondary" disabled={busy} onClick={() => {
          if (!window.confirm('Восстановить эту версию в черновик?')) return
          setBusy(true)
          void request<Draft>(base + '/restore', 'POST', { revision: saved.revision, version: version.version })
            .then(result => { setSaved(result); setPage(result.snapshot); setPanel(undefined) })
            .catch(() => setError('Не удалось восстановить версию.'))
            .finally(() => setBusy(false))
        }}>Восстановить в черновик</button></li>)}</ul>
      <button className="secondary" onClick={() => setPanel(undefined)}>Вернуться к редактору</button>
    </section> : panel === 'publish' ? <section className="desk-card">
      <h2>Публикация страницы выбора</h2>
      <ul>{fields.filter(([key]) => baseline[key] !== page[key]).map(([key, label]) =>
        <li key={key}>{label} · {baseline[key]} → {page[key]}</li>)}</ul>
      {JSON.stringify(baseline.cards) !== JSON.stringify(page.cards) && <p>Карточки заведений изменены.</p>}
      {!canPublish && <p role="alert">Покажите хотя бы одну карточку заведения.</p>}
      <button className="primary" disabled={!canPublish || busy || dirty} onClick={() => {
        setBusy(true)
        void request<Snapshot>(base + '/publish', 'POST', saved)
          .then(result => { setPublished(result); setPanel(undefined) })
          .catch(() => setError('Не удалось опубликовать страницу.'))
          .finally(() => setBusy(false))
      }}>Подтвердить публикацию</button>
      <button className="secondary" onClick={() => setPanel(undefined)}>Вернуться к редактору</button>
    </section> : <>
      <section className="desk-card">
        <h2>Страница</h2>
        <label className="cms-field">Загрузить фотографию
          <input type="file" accept=".jpg,.jpeg,.png,.webp" onChange={event => {
            const file = event.target.files?.[0]
            if (file) void upload(file)
            event.target.value = ''
          }} />
        </label>
        <CmsImagePicker site="chooser" request={request} onSelect={ids => setPage({ ...page, background: ids[0] })} />
        {page.background && <button className="secondary" onClick={() => {
          const next = { ...page }
          delete next.background
          setPage(next)
        }}>Убрать фон</button>}
        {fields.map(([key, label, max]) => <label className="cms-field" key={key}>{label}
          <input value={page[key]} maxLength={max} onChange={event => {
            setError('')
            setPage({ ...page, [key]: event.target.value })
          }} />
        </label>)}
      </section>
      <section className="desk-card"><h2>Карточки заведений</h2>
        <div className="cms-page-grid">{page.cards.map((card, index) => <article key={card.id}
          className="desk-card" onDragOver={event => { if (dragged) event.preventDefault() }}
          onDrop={event => { event.preventDefault(); if (dragged) move(dragged, index); setDragged(undefined) }}>
          <div className="cms-actions">
            <h3 draggable onDragStart={event => {
              event.dataTransfer.setData('text/plain', card.id)
              setDragged(card.id)
            }} onDragEnd={() => setDragged(undefined)}>{card.name}</h3>
            <button className="secondary" disabled={index === 0} onClick={() => move(card.id, index - 1)}>↑ Вверх</button>
            <button className="secondary" disabled={index === page.cards.length - 1} onClick={() => move(card.id, index + 1)}>↓ Вниз</button>
          </div>
          {([['name', 'Название', 160], ['intro', 'Краткое описание', 6000], ['button', 'Текст кнопки', 100]] as const)
            .map(([key, label, max]) => <label key={key} className="cms-field">{label}
              <input value={card[key]} maxLength={max} onChange={event => {
                setError('')
                update(card.id, { [key]: event.target.value })
              }} />
            </label>)}
          <CmsImagePicker site="chooser" request={request} onSelect={ids => { if (ids[0]) void pickCardImage(card.id, ids[0]) }} />
          {(['x', 'y'] as const).map(axis => <label key={axis} className="cms-field">
            {axis === 'x' ? 'Горизонтальный фокус' : 'Вертикальный фокус'}
            <input type="range" min={0} max={100} value={card.focus?.[axis] ?? 50}
              onChange={event => update(card.id, { focus: {
                x: card.focus?.x ?? 50, y: card.focus?.y ?? 50, [axis]: Number(event.target.value),
              } })} />
          </label>)}
          <label><input type="checkbox" checked={card.visible} onChange={event =>
            update(card.id, { visible: event.target.checked })} /> Показывать карточку</label>
        </article>)}</div>
      </section>
    </>}
  </div>
}
