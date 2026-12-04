import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { Venue } from './api'
import { venueApi, type Booking, type DayLoad, type Fields, type Guest, type History, type Status } from './bookingApi'
import { Administration } from './Administration'
import { browserDialTarget, dialTarget, displayPhone, loadLevel, revealDistance, swipeOffset, swipeResult } from './bookingActions'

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
  const [counts, setCounts] = useState<Record<string, Pick<DayLoad, 'reservations' | 'guests'>>>({})
  useEffect(() => {
    let active = true
    const date = today()
    Promise.all(venues.map(async (venue) => {
      try {
        const month = await venueApi(venue.id).calendar(date.slice(0, 7))
        return [venue.id, month.find((day) => day.date === date) ?? { reservations: 0, guests: 0 }] as const
      } catch {
        return [venue.id, undefined] as const
      }
    })).then((values) => {
      if (active) {
        const totals: Record<string, Pick<DayLoad, 'reservations' | 'guests'>> = {}
        for (const [venue, count] of values) if (count !== undefined) totals[venue] = count
        setCounts(totals)
      }
    })
    return () => { active = false }
  }, [venues])

  return <><h1>Выберите заведение</h1><div className="venues">
    {venues.map((venue) => <button key={venue.id} className={`venue ${venue.id}`}
      onClick={() => onPick(venue)}>
      <span className="venue-photo" aria-hidden="true" />
      <span className="venue-caption"><span>{venue.name}{counts[venue.id] &&
        <small>Броней: {counts[venue.id].reservations} · Гостей: {counts[venue.id].guests}</small>}
      </span><span aria-hidden="true">›</span></span>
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
  const [callFor, setCallFor] = useState<string>()
  const [revealedId, setRevealedId] = useState<string>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refresh, reload] = useState(0)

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
      }, (failure: unknown) => {
        if (active) { setEntries([]); setError(message(failure)); setLoading(false) }
      })
    }
    return () => { active = false }
  }, [api, screen, month, day, search, refresh])

  function navigate(target: typeof screen) {
    setError('')
    setLoading(target === 'calendar' || target === 'day')
    setScreen(target)
    setRevealedId(undefined)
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
    setRevealedId(undefined)
    reload((value) => value + 1)
  }

  function clearSearch() {
    setSearchPhone('')
    setError('')
    if (search) {
      setLoading(true)
      setSearch('')
    }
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
      <button className="icon-button" aria-label="Назад" onClick={() => {
        if (screen === 'calendar') onBack()
        else navigate(screen === 'form' ? 'day' : 'calendar')
      }}>‹</button>
      <h1>{screen === 'calendar' ? venue.name : screen === 'day' ? (search ? 'Поиск броней' : `Брони на ${dateLabel(day)}`)
        : screen === 'settings' ? 'Настройки' : booking ? 'Бронь' : 'Новая бронь'}</h1>
      {admin && screen === 'calendar' && <button className="icon-button" aria-label="Настройки"
        onClick={() => navigate('settings')}>⚙</button>}
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    {screen === 'calendar' && <>
      <div className="calendar-panel panel">
      <div className="month"><button className="icon-button" aria-label="Предыдущий месяц" onClick={() => changeMonth(-1)}>‹</button>
        <strong>{monthDate.toLocaleDateString('ru-RU', {
          month: 'long', year: 'numeric', timeZone: 'UTC',
        })}</strong>
        <button className="icon-button" aria-label="Следующий месяц" onClick={() => changeMonth(1)}>›</button></div>
      <div className="calendar" aria-busy={loading}>
        {weekdays.map((weekday) => <span className="weekday" key={weekday}>{weekday}</span>)}
        {Array.from({ length: blanks }, (_, i) => <span key={`blank-${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const date = month + '-' + String(i + 1).padStart(2, '0')
          const load = loads.find((item) => item.date === date)
          return <button key={date} data-load={loadLevel(load?.reservations ?? 0)}
            aria-pressed={date === day} aria-current={date === today() ? 'date' : undefined}
            aria-label={`${dateLabel(date)}, броней ${load?.reservations ?? 0}, гостей ${load?.guests ?? 0}`}
            onClick={() => setDay(date)}>{i + 1}
            {load && <small>{load.reservations}/{load.guests}</small>}
          </button>
        })}
      </div>
      <ul className="calendar-legend" aria-label="Количество броней">
        <li><span data-load="low" />1–2</li><li><span data-load="medium" />3–5</li>
        <li><span data-load="high" />6+</li>
      </ul>
      </div>
      <div className="panel stack calendar-summary"><div><strong>{dateLabel(day)}</strong>
        <small>{loading ? 'Загрузка…' : `Броней: ${currentLoad?.reservations ?? 0} · Гостей: ${currentLoad?.guests ?? 0}`}</small></div>
        <button className="primary" onClick={() => { setSearch(''); setSearchPhone(''); navigate('day') }}>
          Открыть список</button></div>
    </>}
    {screen === 'day' && <>
      {!loading && !search && <p className="muted day-count">Броней: {active.length} · Гостей: {active.reduce((count, item) => count + item.count, 0)}</p>}
      <form className="phone-search" onSubmit={saveSearch}>
        <div className="search-field">
          <SearchIcon />
          <input aria-label="Поиск по телефону" aria-describedby="phone-search-help" placeholder="Поиск по телефону"
            type="tel" value={searchPhone} onChange={(event) => setSearchPhone(event.target.value)} />
          {searchPhone && <button type="button" className="icon-button" aria-label="Очистить поиск"
            onClick={clearSearch}>×</button>}
        </div>
        <button className="primary" type="submit">Найти</button>
        <small id="phone-search-help" className="muted">Полный номер или последние 4 цифры</small>
      </form>
      {search && !loading && !error && <p role="status"><strong>Найдено: {entries.length}</strong></p>}
      {loading ? <p role="status">Загружаем брони…</p> : entries.length ? entries.map((entry) =>
        <BookingRow key={entry.id} entry={entry} showDate={Boolean(search)}
          revealed={revealedId === entry.id}
          reveal={(value) => setRevealedId(value ? entry.id : undefined)}
          onOpen={() => { setBooking(entry); navigate('form') }}
          onCall={() => { setRevealedId(undefined); setCallFor(entry.phone) }}
          onStatus={() => { setRevealedId(undefined); setStatusFor(entry) }}
        />) : !error && <p className="muted">{search ? 'Совпадений нет' : 'Броней нет'}</p>}
      <div className="bottom-action"><button className="primary" onClick={() => { setBooking(undefined); navigate('form') }}>
        Новая бронь</button></div>
    </>}
    {screen === 'form' && <BookingForm key={booking?.id ?? 'new'} api={api} venue={venue}
      initial={booking} day={day} onBooking={setBooking} onStatus={setStatusFor}
      onCall={setCallFor}
      done={(date) => {
        setDay(date); setMonth(date.slice(0, 7)); setSearch(''); setSearchPhone(''); navigate('day')
      }} />}
    {screen === 'settings' && admin && <Administration venue={venue} venues={venues} onPick={onPick} />}
    {statusFor && <StatusSheet entry={statusFor} pending={pending}
      onClose={() => setStatusFor(undefined)} onSelect={saveStatus} />}
    {callFor && <CallSheet key={callFor} phone={callFor} onClose={() => setCallFor(undefined)} />}
  </>
}

function PhoneIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d="M7 3H4a1 1 0 0 0-1 1c0 9.4 7.6 17 17 17a1 1 0 0 0 1-1v-3l-5-2-2 2c-3-1.4-5.6-4-7-7l2-2-2-5Z" />
  </svg>
}

function SearchIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" />
  </svg>
}

function CalendarIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <rect x="3" y="5" width="18" height="16" rx="2" /><path d="M7 3v4m10-4v4M3 10h18" />
  </svg>
}

function EditIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d="m4 20 4.5-1 11-11a1.8 1.8 0 0 0 0-2.5L18.5 4a1.8 1.8 0 0 0-2.5 0l-11 11L4 20Zm9.5-13.5L17 10" />
  </svg>
}

function CloseIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d="m5 5 14 14m0-14L5 19" />
  </svg>
}

function BookingRow({ entry, showDate, revealed, reveal, onOpen, onCall, onStatus }: {
  entry: Booking; showDate: boolean; revealed: boolean; reveal: (value: boolean) => void
  onOpen: () => void; onCall: () => void; onStatus: () => void
}) {
  const row = useRef<HTMLElement>(null)
  const suppressClick = useRef(false)
  const [offset, setOffset] = useState<number>()

  useEffect(() => {
    const element = row.current
    if (!element) return
    let start: { id: number; x: number; y: number } | undefined
    let horizontal = false
    const begin = (event: TouchEvent) => {
      suppressClick.current = false
      horizontal = false
      start = undefined
      if (event.touches.length !== 1) return
      const { identifier, clientX, clientY } = event.touches[0]
      start = { id: identifier, x: clientX, y: clientY }
    }
    const move = (event: TouchEvent) => {
      if (!start || event.touches.length !== 1) return
      const point = event.touches[0]
      if (point.identifier !== start.id) return
      const dx = point.clientX - start.x
      const dy = point.clientY - start.y
      if (!horizontal && Math.abs(dy) >= 8 && Math.abs(dy) >= Math.abs(dx)) {
        start = undefined
        return
      }
      if (!horizontal && (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy) * 1.3)) return
      horizontal = true
      suppressClick.current = true
      if (event.cancelable) event.preventDefault()
      setOffset(swipeOffset(dx, revealed))
    }
    const cancel = () => { start = undefined; setOffset(undefined) }
    const end = (event: TouchEvent) => {
      if (!start) return
      const point = Array.from(event.changedTouches).find((touch) => touch.identifier === start?.id)
      if (!point) return
      const dx = point.clientX - start.x
      const dy = point.clientY - start.y
      if (horizontal || (Math.abs(dx) >= 32 && Math.abs(dx) > Math.abs(dy) * 1.3)) {
        suppressClick.current = true
        if (event.cancelable) event.preventDefault()
        reveal(swipeResult(dx, revealed))
      }
      cancel()
    }
    element.addEventListener('touchstart', begin, { passive: true })
    element.addEventListener('touchmove', move, { passive: false })
    element.addEventListener('touchend', end, { passive: false })
    element.addEventListener('touchcancel', cancel, { passive: true })
    return () => {
      element.removeEventListener('touchstart', begin)
      element.removeEventListener('touchmove', move)
      element.removeEventListener('touchend', end)
      element.removeEventListener('touchcancel', cancel)
    }
  }, [revealed, reveal])

  return <div className="swipe-card">
    <button className="swipe-action" tabIndex={revealed ? 0 : -1} aria-hidden={!revealed}
      onClick={onStatus}>Статус</button>
    <article ref={row} className="booking-row" data-dragging={offset !== undefined}
      style={{ transform: `translateX(${offset ?? (revealed ? -revealDistance : 0)}px)` }}
      onClickCapture={(event) => {
        if (!suppressClick.current || event.detail === 0) return
        suppressClick.current = false
        event.preventDefault()
        event.stopPropagation()
      }}>
      {showDate && <small className="muted">{dateLabel(entry.date)}</small>}
      <button className="booking-details" onClick={onOpen}>
        <strong className="booking-time">{clock(entry.time)}</strong>
        <span><strong>{entry.name}</strong><small>Гостей: {entry.count}</small></span>
      </button>
      <div className="booking-actions">
        <button className="call-button" onClick={onCall}><PhoneIcon />Позвонить</button>
        <button className={`status ${entry.status}`} onClick={onStatus}>{statuses[entry.status]}</button>
      </div>
    </article>
  </div>
}

function CallSheet({ phone, onClose }: { phone: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const number = useRef<HTMLInputElement>(null)
  const [feedback, setFeedback] = useState('')
  const telegram = window.Telegram?.WebApp
  const target = dialTarget(phone)
  const fallback = browserDialTarget(phone)
  useEffect(() => { dialog.current?.showModal() }, [])

  async function copyNumber() {
    try {
      await navigator.clipboard.writeText(phone)
      setFeedback('Номер скопирован')
    } catch {
      number.current?.focus()
      number.current?.select()
      setFeedback('Номер выделен. Выберите «Скопировать».')
    }
  }

  return <dialog ref={dialog} className="sheet call-sheet" onCancel={onClose} aria-labelledby="call-title">
    <div className="summary"><h2 id="call-title">Позвонить</h2>
      <button className="icon-button" aria-label="Закрыть" onClick={onClose}>×</button></div>
    <input ref={number} className="phone-number" aria-label="Телефон гостя" readOnly value={displayPhone(phone)} />
    {target && <a className="primary dial-link" href={target}
      target={telegram?.platform === 'ios' ? '_blank' : undefined}
      rel={telegram?.platform === 'ios' ? 'noopener noreferrer' : undefined}>Позвонить</a>}
    {fallback && <a className="call-button dial-link" href={fallback} onClick={(event) => {
      event.preventDefault()
      const url = new URL(fallback, location.origin).href
      if (telegram?.openLink) telegram.openLink(url)
      else window.open(url, '_blank', 'noopener,noreferrer')
    }}>Открыть в браузере</a>}
    <button className="call-button" onClick={copyNumber}>Скопировать номер</button>
    {feedback && <small role="status">{feedback}</small>}
  </dialog>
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

function BookingForm({ api, venue, initial, day, onBooking, onStatus, onCall, done }: {
  api: Api; venue: Venue; initial?: Booking; day: string
  onBooking: (booking: Booking) => void; onStatus: (booking: Booking) => void
  onCall: (phone: string) => void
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
  const [editing, setEditing] = useState(!initial)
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
    {initial && !editing && <section className="panel booking-profile stack">
      <h2>{initial.name}</h2>
      <p>{dateLabel(initial.date)} · {clock(initial.time)}</p>
      <p>Гостей: {initial.count}</p>
      {initial.comment && <p className="muted">{initial.comment}</p>}
      <button className={`status ${initial.status}`}
        onClick={() => onStatus(initial)}>{statuses[initial.status]}</button>
      <div className="profile-actions">
        <button className="call-button" aria-label="Позвонить" onClick={() => onCall(initial.phone)}><PhoneIcon /></button>
        <button className="call-button" aria-label="Редактировать" onClick={() => setEditing(true)}><EditIcon /></button>
        <button className="call-button danger" aria-label="Удалить" disabled={pending} onClick={remove}><CloseIcon /></button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </section>}
    {editing && <form className="stack edit-form" onSubmit={submit}>
      <label><span id="booking-date-label">Дата</span><span className="native-picker">
        <span aria-hidden="true"><CalendarIcon />{fields.date
          ? dateLabel(fields.date) + ' ' + fields.date.slice(0, 4)
          : 'Выберите дату'}</span>
        <input type="date" aria-labelledby="booking-date-label" required value={fields.date}
          onChange={(event) => update('date', event.target.value)} />
      </span></label>
      <label>Время<select required value={fields.time} onChange={(event) => update('time', event.target.value)}>
        <option value="">Выберите время</option>{times.map((item) => <option key={item}>{item}</option>)}
      </select></label>
      <label>Телефон<input type="tel" required maxLength={32} value={fields.phone}
        onChange={(event) => update('phone', event.target.value)} /></label>
      {guest && (guest.visits > 0 || guest.no_shows.length > 0 || guest.comments.length > 0) &&
        <div className="panel stack guest-panel">
          {guest.name && <strong>{guest.name}</strong>}
          <span>Визитов: {guest.visits} · Неявок: {guest.no_shows.length}</span>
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
      <div className="bottom-action"><button className="primary" disabled={pending}>
        {pending ? 'Сохраняем…' : 'Сохранить'}</button></div>
    </form>}
    {initial && <details className="panel"><summary>История изменений</summary>
      <ul className="history-list">{history.map((event, index) => <li key={`${event.occurred_at}-${index}`}>
        <h3>{event.action === 'created' ? 'Бронь создана' : event.action === 'deleted' ? 'Бронь удалена' :
          event.after.status === 'confirmed' && event.before.status !== 'confirmed' ? 'Бронь подтверждена' :
            event.after.status !== event.before.status ? statuses[event.after.status as Status] : 'Бронь изменена'}</h3>
        <strong>{event.actor_name || 'Сотрудник'}</strong>
        {event.actor_username && <small>@{event.actor_username}</small>}
        <time dateTime={event.occurred_at}>{new Date(event.occurred_at).toLocaleString('ru-RU', {
          day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
        })}</time>
      </li>)}</ul></details>}
  </>
}
