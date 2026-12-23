import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { ChevronLeft, ChevronRight, Phone, RefreshCw } from 'lucide-react'
import { dialTarget, displayPhone } from './bookingActions'
import {
  BookingApiError, type Booking, type Fields, type WebsiteRequestChange,
  type WebsiteRequestDetail, type WebsiteRequestSummary, type venueApi,
} from './bookingApi'
import { bookingDateLabel } from './bookingDates'
import { Button } from './components/ui/button'
import { Input, Textarea } from './components/ui/fields'
import { Sheet, SheetTitle } from './components/ui/sheet'
import { useLeaveForm, useProtectForm } from './FormProtection'
import { useLiveData } from './useLiveData'

type Api = ReturnType<typeof venueApi>
type Status = WebsiteRequestSummary['status']
type View = 'active' | 'history'
type Mode = 'detail' | 'edit' | 'reject' | 'restore'
type Reject = Extract<WebsiteRequestChange, { action: 'reject' }>
const pageSize = 50
const maxOffset = 10_000

const labels: Record<Status, string> = {
  new: 'Новая', unreachable: 'Не дозвонились', confirmed: 'Подтверждена',
  rejected: 'Отклонена', expired: 'Просрочена',
}
const filters: Record<View, [Status | '', string][]> = {
  active: [['', 'Все'], ['new', 'Новые'], ['unreachable', 'Не дозвонились']],
  history: [['', 'Все'], ['confirmed', 'Подтверждённые'], ['rejected', 'Отклонённые'], ['expired', 'Просроченные']],
}
const reasons: Record<Reject['reason'], string> = {
  no_capacity: 'Нет свободных мест', guest_declined: 'Гость отказался', could_not_reach: 'Не удалось связаться',
  duplicate: 'Дублирующая заявка', other: 'Другая причина',
}
const actions: Record<string, string> = {
  received: 'Получена с сайта', edit: 'Заявка изменена', unreachable: 'Не дозвонились',
  reject: 'Заявка отклонена', confirmed: 'Бронь подтверждена', expired: 'Время заявки истекло',
  restore: 'Заявка восстановлена',
}
const fieldNames = {
  date: 'Дата', time: 'Время', count: 'Количество гостей', name: 'Имя', phone: 'Телефон', comment: 'Комментарий',
} as const
const timestamp = (value: string) => new Date(value).toLocaleString('ru-RU', {
  day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
})
const fieldsOf = (item: WebsiteRequestDetail): Fields => ({
  date: item.date, time: item.time.slice(0, 5), count: item.count, name: item.name, phone: item.phone, comment: item.comment,
})
const dateLabel = (item: WebsiteRequestSummary) => bookingDateLabel(item.date, true) + ' · ' + item.time.slice(0, 5)
const message = (reason: unknown) => reason instanceof Error ? reason.message : 'Не удалось выполнить действие. Попробуйте снова.'

function StatusBadge({ status }: { status: Status }) {
  return <span className={'booking-status website-request-status ' + status}>{labels[status]}</span>
}

function LoadError({ title, retry }: { title: string; retry: () => void }) {
  return <section className="panel stack load-error" role="alert">
    <h2>{title}</h2><p>Проверьте соединение и попробуйте снова.</p>
    <Button variant="outline" onClick={retry}>Повторить загрузку</Button>
  </section>
}

function DateTime({ date, time, change }: {
  date: string; time: string; change: (key: 'date' | 'time', value: string) => void
}) {
  return <div className="website-request-fields">
    <label>Дата<Input required type="date" value={date} onChange={event => change('date', event.target.value)} /></label>
    <label>Время<Input required type="time" value={time} onChange={event => change('time', event.target.value)} /></label>
  </div>
}

function RequestHistory({ entry }: { entry: WebsiteRequestDetail }) {
  return <section className="panel stack">
    <h3>История действий</h3>
    {entry.history.map((event, index) => {
      const changed = event.action === 'edit' || event.action === 'restore'
        ? Object.entries(fieldNames).filter(([key]) => event.before?.[key] !== event.after?.[key]) : []
      return <div className="website-request-event" key={index}>
        <strong>{actions[event.action]}</strong>
        <p className="muted text-sm">{timestamp(event.occurred_at)}{event.actor_name && ' · ' + event.actor_name}</p>
        {event.reason && <p>{reasons[event.reason]}</p>}
        {event.comment && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{event.comment}</p>}
        {changed.map(([key, label]) => <p className="text-sm [overflow-wrap:anywhere]" key={key}>
          {label}: {String(event.before?.[key] ?? '—')} → {String(event.after?.[key] ?? '—')}
        </p>)}
      </div>
    })}
  </section>
}

function RequestCard({ api, id, venueName, onBack, onChanged, onConfirmed, onBooking }: {
  api: Api; id: string; venueName: string; onBack: () => void; onChanged: () => void
  onConfirmed: (booking: Booking) => void; onBooking: (booking: Booking) => void
}) {
  const [entry, setEntry] = useState<WebsiteRequestDetail>()
  const [mode, setMode] = useState<Mode>('detail')
  const [draft, setDraft] = useState<Fields>()
  const [rejection, setRejection] = useState<Reject['reason'] | ''>('')
  const [comment, setComment] = useState('')
  const [agreed, setAgreed] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState(false)
  const [missing, setMissing] = useState(false)
  const [conflict, setConflict] = useState<WebsiteRequestDetail>()
  const [pending, setPending] = useState(false)
  const request = useRef<AbortController>(null)
  const leave = useLeaveForm()
  const dirty = Boolean(mode === 'edit' && draft && entry && JSON.stringify(draft) !== JSON.stringify(fieldsOf(entry))
    || mode === 'reject' && (rejection || comment) || mode === 'restore' && (draft?.date || draft?.time || agreed))
  useProtectForm(dirty, pending)

  const load = useCallback((signal?: AbortSignal) => {
    setLoadError(false)
    setMissing(false)
    return api.websiteRequest(id, signal).then(result => { if (!signal?.aborted) setEntry(result) },
      (reason: unknown) => {
        if (signal?.aborted) return
        setMissing(reason instanceof BookingApiError && reason.status === 404)
        setLoadError(true)
      })
  }, [api, id])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort(); request.current?.abort() }
  }, [load])

  function navigate(next: Mode) {
    setError(''); setConflict(undefined); setMode(next)
    if (entry && next === 'edit') setDraft(fieldsOf(entry))
    if (entry && next === 'restore') {
      setDraft({ ...fieldsOf(entry), date: '', time: '' }); setAgreed(false)
    }
    if (next === 'reject') { setRejection(''); setComment('') }
  }

  async function run<T>(task: (signal: AbortSignal) => Promise<T>, apply: (data: T) => void) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setPending(true); setError('')
    try {
      const data = await task(controller.signal)
      if (!controller.signal.aborted) apply(data)
    } catch (reason) {
      if (controller.signal.aborted) return
      setError(confirming && reason instanceof BookingApiError && (reason.fields.time || reason.status === 422)
        ? 'Время заявки недоступно. Согласуйте другое время с гостем.' : message(reason))
      if (reason instanceof BookingApiError && (reason.status === 409 || mode === 'detail' && reason.status === 422)) {
        try {
          const latest = await api.websiteRequest(id, controller.signal)
          if (controller.signal.aborted) return
          if (mode === 'edit' && entry && (latest.version !== entry.version || latest.status !== entry.status)) {
            setConflict(latest)
          } else if (mode === 'detail' && entry && (latest.status !== entry.status ||
              latest.version !== entry.version || latest.requires_new_time !== entry.requires_new_time)) {
            setConfirming(false); setEntry(latest); onChanged()
          }
        } catch { /* Keep the original error and form values. */ }
      }
    } finally {
      request.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }

  function change(data: WebsiteRequestChange) {
    void run(signal => api.changeWebsiteRequest(id, data, signal), next => {
      setEntry(next); navigate('detail'); onChanged()
    })
  }

  const title = mode === 'edit' ? 'Изменить заявку' : mode === 'reject' ? 'Отклонить заявку'
    : mode === 'restore' ? 'Согласовать новое время' : 'Заявка'
  const back = () => leave(mode === 'detail' ? onBack : () => navigate('detail'))
  return <>
    <RequestHeader title={title} venueName={venueName} back={back} />
    {!entry ? missing ? <section className="panel stack" role="status">
      <h2>Заявка недоступна</h2><p>Нажмите «Назад», чтобы открыть список заявок.</p>
    </section> : loadError ? <LoadError title="Не удалось загрузить заявку" retry={() => { void load() }} />
      : <p role="status">Загружаем заявку…</p> : mode === 'detail' ? <>
      <section className="panel stack">
        <div className="website-request-heading"><h2 className="[overflow-wrap:anywhere]">{entry.name}</h2>
          <StatusBadge status={entry.status} /></div>
        <p>{dateLabel(entry)}<br />Гостей: {entry.count}</p>
        <p>{displayPhone(entry.phone)}</p>
        {entry.comment && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.comment}</p>}
        <p className="muted text-sm">Получена {timestamp(entry.created_at)}</p>
        {entry.status === 'rejected' && (() => {
          const rejected = entry.history.find(event => event.action === 'reject')
          return rejected?.reason && <div className="website-request-event"><h3>Причина отклонения</h3>
            <p>{reasons[rejected.reason]}</p>{rejected.comment && <p>{rejected.comment}</p>}</div>
        })()}
        {(entry.status === 'new' || entry.status === 'unreachable') && <div className="website-request-actions">
          {dialTarget(entry.phone) && <Button asChild variant="primary">
            <a href={dialTarget(entry.phone)} className="dial-link flex!"><Phone size={17} aria-hidden="true" />Позвонить гостю</a>
          </Button>}
          <Button variant="outline" disabled={pending} onClick={() => navigate('edit')}>Изменить заявку</Button>
          <Button variant="outline" disabled={pending} onClick={() => { setError(''); setConfirming(true) }}>Подтвердить бронь</Button>
          {entry.status === 'new' && <Button variant="outline" disabled={pending}
            onClick={() => change({ action: 'unreachable', version: entry.version })}>Не дозвонились</Button>}
          <Button variant="outline" className="danger" disabled={pending} onClick={() => navigate('reject')}>Отклонить заявку</Button>
        </div>}
        {error && !confirming && <p className="error" role="alert">{error}</p>}
      </section>
      {filters.history.some(([status]) => status === entry.status) && <RequestHistory entry={entry} />}
      {entry.status === 'confirmed' && entry.reservation_id && <Button variant="primary"
        disabled={pending} onClick={() => { void run(() => api.booking(entry.reservation_id!), onBooking) }}>Открыть бронь</Button>}
      {(entry.status === 'expired' || entry.status === 'rejected') && (() => {
        const needsTime = entry.status === 'expired' || entry.requires_new_time
        return <Button variant="primary" disabled={pending}
          onClick={() => needsTime ? navigate('restore') : change({ action: 'restore', version: entry.version, agreed: false })}>
          {needsTime ? 'Согласовать новое время' : 'Восстановить заявку'}
        </Button>
      })()}
      {confirming && <Sheet className="stack" onClose={() => { if (!pending) setConfirming(false) }}>
        <SheetTitle>Подтвердить бронь?</SheetTitle>
        <p>Подтвердите только если вы созвонились с гостем и согласовали дату и время.</p>
        {error && <p className="error" role="alert">{error}</p>}
        <Button variant="primary" disabled={pending}
          onClick={() => { void run(signal => api.confirmWebsiteRequest(id, entry.version, signal), onConfirmed) }}>
          {pending ? 'Подтверждаем…' : error ? 'Повторить подтверждение' : 'Да, подтвердить бронь'}
        </Button>
        <Button variant="outline" disabled={pending} onClick={() => setConfirming(false)}>Отмена</Button>
      </Sheet>}
    </> : <form className="panel stack" onSubmit={(event: FormEvent) => {
      event.preventDefault()
      if (mode === 'edit' && draft) change({ action: 'edit', fields: draft, version: entry.version })
      if (mode === 'reject' && rejection) change({ action: 'reject', reason: rejection, comment, version: entry.version })
      if (mode === 'restore' && draft) change({
        action: 'restore', date: draft.date, time: draft.time, agreed, version: entry.version,
      })
    }}>
      {draft && mode !== 'reject' && <DateTime date={draft.date} time={draft.time}
        change={(key, value) => setDraft({ ...draft, [key]: value })} />}
      {mode === 'edit' && draft && <>
        <label>Количество гостей<Input type="number" min={1} required value={draft.count}
          onChange={event => setDraft({ ...draft, count: Number(event.target.value) })} /></label>
        <label>Имя<Input required maxLength={160} value={draft.name}
          onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>Телефон<Input type="tel" required value={draft.phone}
          onChange={event => setDraft({ ...draft, phone: event.target.value })} /></label>
        <label>Комментарий<Textarea value={draft.comment}
          onChange={event => setDraft({ ...draft, comment: event.target.value })} /></label>
      </>}
      {mode === 'reject' && <>
        <fieldset className="website-request-reasons"><legend>Причина отклонения</legend>
          {(Object.entries(reasons) as [Reject['reason'], string][]).map(([reason, label]) =>
            <label key={reason}><input type="radio" name="reason" required checked={rejection === reason}
              onChange={() => { setRejection(reason); setError('') }} />{label}</label>)}
        </fieldset>
        <label>Дополнительный комментарий<Textarea maxLength={1000} value={comment}
          onChange={event => setComment(event.target.value)} /></label>
        {rejection === 'other' && !comment.trim() &&
          <p className="error" role="status">Укажите комментарий для другой причины.</p>}
      </>}
      {mode === 'restore' && <label className="website-request-agreed"><input type="checkbox" required checked={agreed}
        onChange={event => setAgreed(event.target.checked)} />Новое время согласовано с гостем</label>}
      {error && <p className="error" role="alert">{error}</p>}
      <Button type="submit" variant={mode === 'reject' ? 'outline' : 'primary'} className={mode === 'reject' ? 'danger' : ''}
        disabled={pending || mode === 'reject' && (!rejection || rejection === 'other' && !comment.trim())}>
        {mode === 'edit' ? 'Сохранить изменения' : mode === 'reject' ? 'Отклонить заявку' : 'Восстановить заявку'}
      </Button>
      <Button type="button" variant="outline" disabled={pending} onClick={back}>Отмена</Button>
    </form>}
    {conflict && draft && <Sheet className="stack" onClose={() => setConflict(undefined)}>
      <SheetTitle>Заявка уже изменена</SheetTitle>
      <p>Коллега обновил заявку. Сверьте изменения перед сохранением.</p>
      <section className="panel stack">
        <div><h3>Текущая заявка</h3><p>{dateLabel(conflict)} · {labels[conflict.status]}</p></div>
        <div><h3>Ваши правки</h3><p>{bookingDateLabel(draft.date, true)} · {draft.time}</p></div>
        {(Object.keys(fieldNames) as (keyof Fields)[]).filter(key => key !== 'date' && key !== 'time' &&
          draft[key] !== fieldsOf(conflict)[key]).map(key => <p className="[overflow-wrap:anywhere]" key={key}>
          {fieldNames[key]}: {fieldsOf(conflict)[key] || '—'} → {draft[key] || '—'}
        </p>)}
      </section>
      <Button variant="primary" onClick={() => { setEntry(conflict); navigate('detail') }}>Загрузить актуальную заявку</Button>
      <Button variant="outline" onClick={() => setConflict(undefined)}>Вернуться к редактированию</Button>
    </Sheet>}
  </>
}

function RequestHeader({ title, venueName, back, refresh }: {
  title: string; venueName: string; back: () => void; refresh?: () => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { heading.current?.focus() }, [title])
  return <>
    <header className="screen-header">
      <Button className="icon-button" aria-label="Назад" onClick={back}><ChevronLeft aria-hidden="true" /></Button>
      <h1 ref={heading} tabIndex={-1}>{title}</h1>
      {refresh && <Button className="icon-button" aria-label="Обновить" onClick={refresh}><RefreshCw aria-hidden="true" /></Button>}
    </header>
    <p className="muted [overflow-wrap:anywhere]">{venueName}</p>
  </>
}

export function WebsiteRequests({ api, venueId, venueName, initialRequestId, onBack, onCalendar, onBooking, desktop = false }: {
  api: Api; venueId: string; venueName: string; initialRequestId?: string; desktop?: boolean
  onBack: () => void; onCalendar: (date: string) => void; onBooking: (booking: Booking) => void
}) {
  const [confirmed, setConfirmed] = useState<Booking>()
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState(initialRequestId)
  const [offset, setOffset] = useState(0)
  const [view, setView] = useState<View>('active')
  const [status, setStatus] = useState<Status | ''>('')
  const load = useCallback((signal: AbortSignal) =>
    api.websiteRequests(pageSize, offset, view, status, signal), [api, offset, view, status])
  const leave = useLeaveForm()
  const queue = useLiveData(selected && !desktop ? undefined : [venueId, view, status, offset, revision].join(':'), load)
  const page = queue.result?.data

  const detail = selected ? <RequestCard key={selected} api={api} id={selected} venueName={venueName}
    onBack={() => setSelected(undefined)} onBooking={onBooking}
    onChanged={() => { setRevision(num => num + 1); setOffset(0) }}
    onConfirmed={booking => {
      setConfirmed(booking); setSelected(undefined); setOffset(0); setRevision(value => value + 1)
    }} /> : null
  if (detail && !desktop) return detail

  const list = <>
    <RequestHeader title="Заявки" venueName={venueName} back={onBack} refresh={() => queue.refresh()} />
    <div className="website-request-tabs">
      {(['active', 'history'] as const).map(item => <Button key={item} variant="outline" aria-pressed={view === item}
        onClick={() => { setView(item); setStatus(''); setOffset(0) }}>
        {item === 'history' ? 'История' : <>Активные{page && ' · ' + page.active_count}</>}
      </Button>)}
    </div>
    <div className="website-request-filters">
      {filters[view].map(([value, name]) => <Button key={value} variant="outline" aria-pressed={status === value}
        onClick={() => { setStatus(value); setOffset(0) }}>{name}</Button>)}
    </div>
    {confirmed && <section className="panel stack">
      <p role="status">Бронь подтверждена: {bookingDateLabel(confirmed.date, true)} · {confirmed.time.slice(0, 5)}</p>
      <Button variant="outline" onClick={() => onCalendar(confirmed.date)}>Открыть календарь на дату брони</Button>
    </section>}
    {!queue.result ? <p role="status">Загружаем заявки…</p>
      : !page ? <LoadError title="Не удалось загрузить заявки" retry={() => queue.refresh()} />
      : <>
        {queue.result.error && <div className="panel refresh-warning" role="alert">
          <p>Не удалось обновить заявки. Показаны последние загруженные данные.</p>
          <Button variant="outline" onClick={() => queue.refresh()}>Повторить обновление</Button>
        </div>}
        {page.entries.length === 0 ? <section className="panel stack">
          <h2>{offset || status ? 'Заявок нет' : view === 'active' ? 'Активных заявок нет' : 'История заявок пуста'}</h2>
          {!offset && !status && view === 'active' && <p className="muted">Обработанные заявки доступны в истории.</p>}
        </section> : <ul className="stack list-none p-0" aria-label="Заявки с сайта" role="list">
          {page.entries.map(entry => <li key={entry.id}>
            <Button className="website-request-row w-full justify-between text-left"
              aria-current={desktop && selected === entry.id ? "true" : undefined}
              onClick={() => leave(() => { setConfirmed(undefined); setSelected(entry.id) })}>
              <span className="website-request-row-content"><strong className="[overflow-wrap:anywhere]">{entry.name}</strong>
                <span className="muted">{dateLabel(entry)} · Гостей: {entry.count}</span>
                <span><StatusBadge status={entry.status} /></span></span>
              <ChevronRight className="shrink-0" size={18} aria-hidden="true" />
            </Button>
          </li>)}
        </ul>}
      </>}
    {(offset > 0 || page?.has_more && offset < maxOffset) &&
      <div className="flex flex-wrap gap-2" aria-label="Страницы заявок">
        {offset > 0 && <Button variant="outline" onClick={() => setOffset(value => value - pageSize)}>Предыдущие</Button>}
        {page?.has_more && offset < maxOffset &&
          <Button variant="outline" onClick={() => setOffset(value => value + pageSize)}>Следующие</Button>}
      </div>}
  </>
  return desktop ? <div className="desk-columns desk-requests">
    <section className="desk-card">{list}</section>
    <section className="desk-card desk-editor" aria-label="Карточка заявки">
      {detail ?? <p className="desk-empty">Выберите заявку из списка.</p>}
    </section>
  </div> : list
}
