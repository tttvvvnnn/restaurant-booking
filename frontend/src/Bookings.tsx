import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { Venue } from './api'
import { venueApi, type Booking, type DayLoad, type Fields, type Guest, type History, type Status } from './bookingApi'
import { Administration } from './Administration'

const statuses: Record<Status, string> = {
  new: 'Новая', confirmed: 'Подтверждена', arrived: 'Гости пришли',
  no_show: 'Не пришли', cancelled: 'Отменена',
}
const statusEntries = Object.entries(statuses) as [Status, string][]
type Api = ReturnType<typeof venueApi>
const clock = (time: string) => time.slice(0, 5)
const message = (error: unknown) => error instanceof Error ? error.message : 'Произошла ошибка.'
const dateLabel = (value: string) => new Date(value + 'T12:00:00Z')
  .toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' })
const dayKey = (date: Date) => date.toISOString().slice(0, 10)
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']

export function VenuePicker({ venues, onPick }: { venues: Venue[]; onPick: (venue: Venue) => void }) {
  const [counts, setCounts] = useState<Record<string, number>>({})
  useEffect(() => {
    let active = true
    const date = today()
    Promise.all(venues.map(async (venue) => {
      try {
        const month = await venueApi(venue.id).calendar(date.slice(0, 7))
        return [venue.id, month.find((day) => day.date === date)?.reservations ?? 0] as const
      } catch {
        return [venue.id, undefined] as const
      }
    })).then((values) => {
      if (active) {
        const totals: Record<string, number> = {}
        for (const [venue, count] of values) if (count !== undefined) totals[venue] = count
        setCounts(totals)
      }
    })
    return () => { active = false }
  }, [venues])

  return <><h1>Выберите заведение</h1><div className="venues">
    {venues.map((venue) => <button key={venue.id} className={`venue ${venue.id}`}
      onClick={() => onPick(venue)}>
      <span>{venue.name}{counts[venue.id] !== undefined &&
        <small>Броней сегодня · {counts[venue.id]}</small>}</span><span aria-hidden="true">→</span>
    </button>)}
  </div></>
}

export function Bookings({ venue, venues, admin, initialId, onPick, onBack }: {
  venue: Venue; venues: Venue[]; admin: boolean; initialId?: string
  onPick: (venue: Venue) => void; onBack: () => void
}) {
  const api = useMemo(() => venueApi(venue.id), [venue.id])
  const [screen, setScreen] = useState<'calendar' | 'day' | 'form' | 'settings'>('calendar')
  const [day, setDay] = useState(today)
  const [month, setMonth] = useState(day.slice(0, 7))
  const [loads, setLoads] = useState<DayLoad[]>([])
  const [entries, setEntries] = useState<Booking[]>([])
  const [booking, setBooking] = useState<Booking>()
  const [search, setSearch] = useState('')
  const [searchPhone, setSearchPhone] = useState('')
  const [statusFor, setStatusFor] = useState<Booking>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refresh, reload] = useState(0)
  const touch = useRef<{ id: string; x: number; y: number } | null>(null)

  useEffect(() => {
    if (!initialId) return
    let active = true
    api.booking(initialId).then((entry) => {
      if (!active) return
      setBooking(entry)
      setDay(entry.date)
      setMonth(entry.date.slice(0, 7))
      setScreen('form')
    }, (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api, initialId])

  useEffect(() => {
    let active = true
    if (screen === 'calendar') {
      api.calendar(month).then((data) => {
        if (active) { setLoads(data); setLoading(false) }
      }, (failure: unknown) => { if (active) { setError(message(failure)); setLoading(false) } })
    } else if (screen === 'day') {
      const request = search ? api.search(search) : api.day(day)
      request.then((data) => {
        if (active) { setEntries(data); setLoading(false) }
      }, (failure: unknown) => { if (active) { setError(message(failure)); setLoading(false) } })
    }
    return () => { active = false }
  }, [api, screen, month, day, search, refresh])

  function navigate(target: typeof screen) {
    setError('')
    setLoading(target === 'calendar' || target === 'day')
    setScreen(target)
  }

  function changeMonth(offset: number) {
    const [year, index] = month.split('-').map(Number)
    const next = dayKey(new Date(Date.UTC(year, index - 1 + offset, 1)))
    setError('')
    setLoading(true)
    setMonth(next.slice(0, 7))
    setDay(next)
  }

  function saveSearch(event: FormEvent) {
    event.preventDefault()
    const query = searchPhone.trim()
    setLoading(true)
    setError('')
    setSearch(query)
    reload((value) => value + 1)
  }

  async function saveStatus(status: Status) {
    if (!statusFor) return
    setPending(true)
    setError('')
    try {
      const result = await api.update(statusFor, { status })
      setEntries((current) => current.map((entry) => entry.id === result.id ? result : entry))
      if (booking?.id === result.id) setBooking(result)
      setStatusFor(undefined)
    } catch (failure) {
      setStatusFor(undefined)
      setError(message(failure))
      if (screen === 'day') reload((value) => value + 1)
    } finally { setPending(false) }
  }

  const [year, index] = month.split('-').map(Number)
  const monthDate = new Date(Date.UTC(year, index - 1, 1))
  const blanks = (monthDate.getUTCDay() + 6) % 7
  const days = new Date(Date.UTC(year, index, 0)).getUTCDate()
  const currentLoad = loads.find((load) => load.date === day)
  const active = entries.filter((entry) => ['new', 'confirmed', 'arrived'].includes(entry.status))

  return <>
    <header className="screen-header">
      <button aria-label="Назад" onClick={() => {
        if (screen === 'calendar') onBack()
        else navigate(screen === 'form' ? 'day' : 'calendar')
      }}>‹</button>
      <strong>{venue.name}</strong>
      {admin && screen !== 'settings' && <button aria-label="Настройки"
        onClick={() => navigate('settings')}>⚙</button>}
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    {screen === 'calendar' && <>
      <h1>Календарь</h1>
      <div className="month"><button aria-label="Предыдущий месяц" onClick={() => changeMonth(-1)}>‹</button>
        <strong>{monthDate.toLocaleDateString('ru-RU', {
          month: 'long', year: 'numeric', timeZone: 'UTC',
        })}</strong>
        <button aria-label="Следующий месяц" onClick={() => changeMonth(1)}>›</button></div>
      <div className="calendar panel" aria-busy={loading}>
        {weekdays.map((weekday) => <span className="weekday" key={weekday}>{weekday}</span>)}
        {Array.from({ length: blanks }, (_, i) => <span key={`blank-${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const date = month + '-' + String(i + 1).padStart(2, '0')
          const load = loads.find((item) => item.date === date)
          return <button key={date} aria-pressed={date === day} aria-current={date === today() ? 'date' : undefined}
            aria-label={`${dateLabel(date)}, броней ${load?.reservations ?? 0}, гостей ${load?.guests ?? 0}`}
            onClick={() => setDay(date)}>{i + 1}
            {load && <small>{load.reservations}/{load.guests}</small>}
          </button>
        })}
      </div>
      <p className="muted">Брони / гости</p>
      <div className="panel summary"><div><strong>{dateLabel(day)}</strong>
        <small>{loading ? 'Загрузка…' : `Броней · ${currentLoad?.reservations ?? 0} / гостей · ${currentLoad?.guests ?? 0}`}</small></div>
        <button className="primary" onClick={() => { setSearch(''); setSearchPhone(''); navigate('day') }}>
          Открыть список</button></div>
    </>}
    {screen === 'day' && <>
      <h1>Брони на {dateLabel(day)}</h1>
      {!loading && !search && <p>Броней · {active.length} / гостей · {active.reduce((count, item) => count + item.count, 0)}</p>}
      <form className="phone-search" onSubmit={saveSearch}>
        <input aria-label="Поиск по телефону" placeholder="Поиск по телефону"
          type="tel" value={searchPhone} onChange={(event) => setSearchPhone(event.target.value)} />
        <button>Найти</button>
      </form>
      {loading ? <p role="status">Загружаем брони…</p> : entries.length ? entries.map((entry) =>
        <article className="panel booking-row" key={entry.id}
          onTouchStart={(event) => {
            if ((event.target as Element).closest('button,a')) return
            const point = event.touches[0]
            touch.current = { id: entry.id, x: point.clientX, y: point.clientY }
          }} onTouchCancel={() => { touch.current = null }}
          onTouchEnd={(event) => {
            const start = touch.current
            touch.current = null
            const point = event.changedTouches[0]
            if (start?.id === entry.id && Math.abs(start.x - point.clientX) > 55 &&
              Math.abs(start.y - point.clientY) < 35) setStatusFor(entry)
          }}>
          <div className="summary"><strong>{search && `${dateLabel(entry.date)} · `}{clock(entry.time)}</strong>
            <button className={`status ${entry.status}`} onClick={() => setStatusFor(entry)}>
              {statuses[entry.status]}</button></div>
          <button className="name" onClick={() => { setBooking(entry); navigate('form') }}>{entry.name}</button>
          <div className="summary"><span>Гостей · {entry.count}</span>
            <a href={`tel:${entry.phone}`}>Позвонить</a></div>
        </article>) : <p className="muted">Броней нет</p>}
      <button className="primary wide" onClick={() => { setBooking(undefined); navigate('form') }}>
        Новая бронь</button>
    </>}
    {screen === 'form' && <BookingForm key={booking?.id ?? 'new'} api={api} venue={venue}
      initial={booking} day={day} onBooking={setBooking} onStatus={setStatusFor}
      done={(date) => {
        setDay(date); setMonth(date.slice(0, 7)); setSearch(''); setSearchPhone(''); navigate('day')
      }} />}
    {screen === 'settings' && admin && <Administration venue={venue} venues={venues} onPick={onPick} />}
    {statusFor && <StatusSheet entry={statusFor} pending={pending}
      onClose={() => setStatusFor(undefined)} onSelect={saveStatus} />}
  </>
}

function StatusSheet({ entry, pending, onClose, onSelect }: {
  entry: Booking; pending: boolean; onClose: () => void; onSelect: (status: Status) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="sheet" onCancel={(event) => {
    event.preventDefault()
    if (!pending) onClose()
  }} aria-labelledby="status-title">
    <div className="summary"><h2 id="status-title">Сменить статус</h2>
      <button aria-label="Закрыть" disabled={pending} onClick={onClose}>×</button></div>
    {statusEntries.map(([status, title]) => <button key={status} disabled={pending}
      aria-pressed={status === entry.status} className={`status ${status}`}
      onClick={() => onSelect(status)}>{title}</button>)}
  </dialog>
}

function BookingForm({ api, venue, initial, day, onBooking, onStatus, done }: {
  api: Api; venue: Venue; initial?: Booking; day: string
  onBooking: (booking: Booking) => void; onStatus: (booking: Booking) => void
  done: (date: string) => void
}) {
  const [fields, setFields] = useState<Fields>(initial
    ? { ...initial, time: clock(initial.time) }
    : { date: day, time: '', phone: '+7', name: '', count: 2, comment: '' })
  const [slots, setSlots] = useState<string[]>([])
  const [guest, setGuest] = useState<Guest>()
  const [history, setHistory] = useState<History[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())
  const suggested = useRef('')
  const bookingId = initial?.id

  useEffect(() => {
    let active = true
    if (fields.date) api.slots(fields.date).then((values) => {
      if (active) setSlots(values)
    }, (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api, fields.date])

  useEffect(() => {
    let active = true
    if (bookingId) api.history(bookingId).then((data) => {
      if (active) setHistory(data)
    }, (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api, bookingId, initial?.version])

  useEffect(() => {
    let active = true
    const length = fields.phone.replace(/\D/g, '').length
    if (length === 10 || length === 11) {
      const timer = window.setTimeout(() => {
        api.guest(fields.phone).then((data) => {
          if (!active) return
          setGuest(data)
          if (data.name) {
            const name = data.name
            const previous = suggested.current
            suggested.current = name
            setFields((current) => !current.name || current.name === previous ? { ...current, name } : current)
          }
        }, (failure: unknown) => { if (active) setError(message(failure)) })
      }, 250)
      return () => { active = false; window.clearTimeout(timer) }
    }
    return () => { active = false }
  }, [api, fields.phone])

  function update<K extends keyof Fields>(key: K, value: Fields[K]) {
    setFields((current) => ({ ...current, [key]: value, ...(key === 'date' ? { time: '' } : {}) }))
    if (key === 'date') setSlots([])
    if (key === 'phone') setGuest(undefined)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      const result = initial ? await api.update(initial, { fields }) : await api.create(requestId, fields)
      done(result.date)
    } catch (failure) {
      setError(message(failure))
      if (initial) void api.booking(initial.id).then(onBooking, () => undefined)
    } finally { setPending(false) }
  }

  async function remove() {
    if (!initial || !window.confirm('Удалить эту бронь?')) return
    setPending(true)
    try { await api.remove(initial); done(initial.date) }
    catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  const times = [...new Set([...(fields.time ? [fields.time] : []), ...slots])].sort()
  return <>
    <h1>{initial ? 'Бронь' : 'Новая бронь'}</h1>
    {initial && <div className="summary"><button className={`status ${initial.status}`}
      onClick={() => onStatus(initial)}>{statuses[initial.status]}</button>
      <a href={`tel:${initial.phone}`}>Позвонить</a></div>}
    <form className="stack" onSubmit={submit}>
      <label>Дата<input type="date" required value={fields.date}
        onChange={(event) => update('date', event.target.value)} /></label>
      <label>Время<select required value={fields.time} onChange={(event) => update('time', event.target.value)}>
        <option value="">Выберите время</option>{times.map((item) => <option key={item}>{item}</option>)}
      </select></label>
      <label>Телефон<input type="tel" required maxLength={32} value={fields.phone}
        onChange={(event) => update('phone', event.target.value)} /></label>
      {guest && (guest.visits > 0 || guest.no_shows.length > 0 || guest.comments.length > 0) &&
        <div className="panel stack">
          <strong>Визитов · {guest.visits} / неявок · {guest.no_shows.length}</strong>
          {guest.no_shows.length >= 2 && <span className="status no_show">Часто не приходит</span>}
          {!!guest.no_shows.length && <details><summary>Когда не пришли</summary>
            <ul>{guest.no_shows.map((item) => <li key={item.id}>
              {venue.name} · {dateLabel(item.date)} · {clock(item.time)}
            </li>)}</ul></details>}
          {!!guest.comments.length && <details><summary>Прошлые комментарии</summary>
            <ul>{guest.comments.map((item) => <li key={item.id}>
              {dateLabel(item.date)} · {item.comment}
            </li>)}</ul></details>}
        </div>}
      <label>ФИО<input required maxLength={160} value={fields.name}
        onChange={(event) => update('name', event.target.value)} /></label>
      <label>Гостей<input type="number" required min={1} max={999} value={fields.count || ''}
        onChange={(event) => update('count', Number(event.target.value))} /></label>
      <label>Комментарий<textarea maxLength={2000} value={fields.comment ?? ''}
        onChange={(event) => update('comment', event.target.value)} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={pending}>{pending ? 'Сохраняем…' : 'Сохранить'}</button>
    </form>
    {initial && <><details className="panel"><summary>История изменений</summary>
      <ul>{history.map((event) => <li key={event.occurred_at}>
        {new Date(event.occurred_at).toLocaleString('ru-RU')} · {event.actor} · {
          event.action === 'created' ? 'Бронь создана' :
            event.after.status !== event.before.status ? statuses[event.after.status as Status] : 'Бронь изменена'
        }
      </li>)}</ul></details>
      <button className="danger wide" disabled={pending} onClick={remove}>Удалить бронь</button></>}
  </>
}
