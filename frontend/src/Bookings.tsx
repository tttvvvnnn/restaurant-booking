import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { CalendarDays as CalendarIcon, Check, CheckCheck, ChevronLeft, ChevronRight, Clock, CloudOff, Lock, MessageSquare, Pencil as EditIcon, Phone as PhoneIcon, Plus, RefreshCw, Search as SearchIcon, Settings as SettingsIcon, Trash2, TriangleAlert, UserX, X as CloseIcon } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import type { Venue } from './api'
import { venueApi, type BookingCall, type Booking, type Closure, type DayLoad, type Fields, type Guest, type History, type Status } from './bookingApi'
import { Administration } from './Administration'
import { ClosureEditor, formatClosure, offsetDay } from './ClosureEditor'
import { BookingConflict, type Review } from './BookingConflict'
import { BookingCreationConflict } from './BookingCreationConflict'
import { editFields, mergeFields } from './bookingMerge'
import { normalizeBookingPhone } from './bookingPhone'
import { BookingApiError, BookingCreationReplayError } from './bookingApi'
import { browserDialTarget, dialTarget, displayPhone, loadLevel, revealDistance, swipeOffset, swipeResult } from './bookingActions'
import { Badge } from './components/ui/badge'
import { Button } from './components/ui/button'
import { Disclosure } from './components/ui/disclosure'
import { Input, NativeSelect, Textarea } from './components/ui/fields'
import { Sheet, SheetTitle } from './components/ui/sheet'
import { FormProtection, useLeaveForm, useProtectForm } from './FormProtection'
import { bookingClock, bookingDateLabel as dateLabel, bookingHistoryDate } from './bookingDates'
import { useLiveData } from './useLiveData'
import { WebsiteRequests } from './WebsiteRequests'
import { fieldMessages } from './apiErrors'

export const statuses: Record<Status, string> = {
  new: 'Новая', confirmed: 'Подтверждена', arrived: 'Гости пришли',
  no_show: 'Не пришли', cancelled: 'Отменена',
}
export const statusEntries = Object.entries(statuses) as [Status, string][]
const statusIcons = { new: Clock, confirmed: Check, arrived: CheckCheck, no_show: UserX, cancelled: CloseIcon }
type Api = ReturnType<typeof venueApi>
const clock = (time: string) => time.slice(0, 5)
const message = (error: unknown) => error instanceof Error ? error.message : 'Произошла ошибка.'
const dayKey = (date: Date) => date.toISOString().slice(0, 10)
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const plural = new Intl.PluralRules('ru')
const noShowNoun: Partial<Record<Intl.LDMLPluralRule, string>> = { one: 'неявка', few: 'неявки' }

export function closuresOnDay(closures: Closure[], day: string) {
  return closures.filter((item) => item.starts_at.slice(0, 10) <= day && item.ends_at.slice(0, 16) > day + 'T00:00')
}

export function fullyClosed(closures: Closure[], day: string) {
  let end = day + 'T00:00'
  for (const item of closures) {
    const starts = item.starts_at.slice(0, 16)
    const ends = item.ends_at.slice(0, 16)
    if (starts > end) break
    if (ends > end) end = ends
  }
  return end >= offsetDay(day, 1) + 'T00:00'
}

export function closureWarning(entry: Booking, closures: Closure[]) {
  if (!['new', 'confirmed', 'arrived'].includes(entry.status)) return undefined
  const starts = entry.date + 'T' + clock(entry.time)
  if (closures.some((item) => item.starts_at.slice(0, 16) <= starts && starts < item.ends_at.slice(0, 16))) return 0
  for (const item of closures) {
    const minutes = (Date.parse(item.starts_at.slice(0, 16) + 'Z') - Date.parse(starts + 'Z')) / 60000
    if (minutes > 0 && minutes <= 60) return minutes
  }
  return undefined
}

export function VenuePicker({ venues, request, onPick }: {
  venues: Venue[]; request: BookingCall; onPick: (venue: Venue) => void
}) {
  const [counts, setCounts] = useState<Record<string, Pick<DayLoad, 'reservations' | 'guests'>>>({})
  useEffect(() => {
    let active = true
    const date = today()
    Promise.all(venues.map(async (venue) => {
      try {
        const month = await venueApi(venue.id, request).calendar(date.slice(0, 7))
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
  }, [venues, request])

  return <><h1>Выберите заведение</h1><div className="venues">
    {venues.map((venue) => <Button key={venue.id} className={`venue ${venue.id}`}
      onClick={() => onPick(venue)}>
      <span className="venue-photo" aria-hidden="true" />
      <span className="venue-caption"><span>{venue.name}{counts[venue.id] &&
        <small>Броней: {counts[venue.id].reservations} · Гостей: {counts[venue.id].guests}</small>}
      </span><ChevronRight size={20} aria-hidden="true" className="shrink-0 text-muted" /></span>
    </Button>)}
  </div></>
}

type BookingsProps = {
  venue: Venue; venues: Venue[]; admin: boolean; initialId?: string; initialDay?: string; version?: string
  request: BookingCall; accessNotice: string
  initialWebsiteRequestId?: string
  onBack: () => void
}

export function Bookings(props: BookingsProps) {
  return <FormProtection><BookingWorkspace {...props} /></FormProtection>
}

function BookingWorkspace({
  venue, venues, admin, initialId, initialDay, initialWebsiteRequestId, version, request, accessNotice, onBack,
}: BookingsProps) {
  const api = useMemo(() => venueApi(venue.id, request), [venue.id, request])
  const [launchRequestId, setLaunchRequestId] = useState(initialWebsiteRequestId)
  const [workspaceScreen, setScreen] = useState<'calendar' | 'day' | 'form' | 'settings' | 'closure' | 'requests'>(
    initialWebsiteRequestId ? 'requests' : initialDay ? 'day' : 'calendar',
  )
  const screen = !admin && (workspaceScreen === 'settings' || workspaceScreen === 'closure') ? 'calendar' : workspaceScreen
  const [day, setDay] = useState(() => initialDay ?? today())
  const [month, setMonth] = useState(day.slice(0, 7))
  const [editingClosure, setEditingClosure] = useState<Closure>()
  const [booking, setBooking] = useState<Booking>()
  const [editingBooking, setEditingBooking] = useState(false)
  const [replayOpened, setReplayOpened] = useState(false)
  const [search, setSearch] = useState('')
  const [searchPhone, setSearchPhone] = useState('')
  const [statusFor, setStatusFor] = useState<Booking>()
  const [callFor, setCallFor] = useState<string>()
  const [revealedId, setRevealedId] = useState<string>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)
  const leave = useLeaveForm()
  const browsing = screen === 'day' || screen === 'calendar'
  const calendarData = useLiveData(screen === 'calendar' ? month : undefined,
    useCallback(signal => api.calendar(month, signal), [api, month]))
  const dayData = useLiveData(screen === 'day' ? (search ? 'search:' + search : day) : undefined,
    useCallback(signal => search ? api.search(search, signal) : api.day(day, signal), [api, search, day]))
  const closuresData = useLiveData(browsing ? month : undefined,
    useCallback(signal => api.closures(month, signal), [api, month]))
  const activeData = screen === 'calendar' ? calendarData : dayData
  const fresh = activeData.result?.updatedAt
  const refresh = () => { activeData.refresh(); closuresData.refresh() }
  useEffect(() => {
    if (!savedNotice) return
    const timer = window.setTimeout(() => setSavedNotice(false), 3500)
    return () => window.clearTimeout(timer)
  }, [savedNotice])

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

  function navigate(target: typeof screen) {
    setSavedNotice(false)
    setEditingBooking(false)
    setReplayOpened(false)
    setError('')
    setScreen(target)
    setRevealedId(undefined)
  }

  function changeMonth(offset: number) {
    const [year, index] = month.split('-').map(Number)
    const next = dayKey(new Date(Date.UTC(year, index - 1 + offset, 1)))
    setError('')
    setMonth(next.slice(0, 7))
    setDay(next)
  }

  function editClosure(item?: Closure) {
    setEditingClosure(item)
    navigate('closure')
  }

  function saveSearch(event: FormEvent) {
    event.preventDefault()
    const query = searchPhone.trim()
    setError('')
    setSearch(query)
    setRevealedId(undefined)
    if (query === search) dayData.refresh()
  }

  function clearSearch() {
    setSearchPhone('')
    setError('')
    if (search) {
      setSearch('')
    }
  }

  async function saveStatus(status: Status) {
    if (!statusFor) return
    setPending(true)
    setError('')
    try {
      const result = await api.update(statusFor, { status })
      dayData.update(current => current.map(entry => entry.id === result.id ? result : entry))
      if (booking?.id === result.id) setBooking(result)
      setStatusFor(undefined)
    } catch (failure) {
      setStatusFor(undefined)
      setError(message(failure))
    } finally { dayData.refresh(true); setPending(false) }
  }

  const [year, index] = month.split('-').map(Number)
  const monthDate = new Date(Date.UTC(year, index - 1, 1))
  const blanks = (monthDate.getUTCDay() + 6) % 7
  const days = new Date(Date.UTC(year, index, 0)).getUTCDate()
  const loads = calendarData.result?.data
  const entries = dayData.result?.data
  const currentLoad = loads?.find((load) => load.date === day)
  const active = entries?.filter((entry) => ['new', 'confirmed', 'arrived'].includes(entry.status)) ?? []
  const closures = closuresData.result?.data ?? []
  const dayClosures = closuresOnDay(closures, day)
  const dayClosed = fullyClosed(dayClosures, day)

  if (screen === 'requests') return <WebsiteRequests key={venue.id} api={api}
    venueId={venue.id} venueName={venue.name} initialRequestId={launchRequestId}
    onBack={() => leave(() => {
      setLaunchRequestId(undefined)
      navigate('calendar')
    })}
    onBooking={(entry) => {
      setLaunchRequestId(undefined)
      setDay(entry.date)
      setMonth(entry.date.slice(0, 7))
      setBooking(entry)
      navigate('form')
    }}
    onCalendar={(date) => {
      setLaunchRequestId(undefined)
      setDay(date)
      setMonth(date.slice(0, 7))
      navigate('calendar')
    }} />

  return <>
    <header className={`screen-header ${browsing ? 'booking-overview-header' : ''}`}>
      <Button className="icon-button" aria-label="Назад" onClick={() => leave(() => {
        if (screen === 'calendar') onBack()
        else navigate(screen === 'form' ? 'day' : 'calendar')
      })}><ChevronLeft aria-hidden="true" /></Button>
      <h1>{screen === 'calendar' ? venue.name : screen === 'day' ? (search ? 'Поиск броней' : `Брони на ${dateLabel(day)}`)
        : screen === 'settings' ? 'Настройки' : screen === 'closure'
          ? (editingClosure ? 'Изменить закрытие' : 'Закрыть бронирование')
          : replayOpened || editingBooking ? 'Бронь' : booking ? 'Бронирование' : 'Новая бронь'}</h1>
      {admin && screen === 'calendar' && <Button className="icon-button" aria-label="Настройки"
        onClick={() => navigate('settings')}><SettingsIcon aria-hidden="true" /></Button>}
      {browsing && <Button className="icon-button" aria-label="Обновить" onClick={refresh}>
        <RefreshCw aria-hidden="true" /></Button>}
    </header>
    {accessNotice && <p className="panel access-notice" role="status">{accessNotice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {savedNotice && screen === 'day' && <p className="merge-note booking-saved" role="status">Бронь сохранена</p>}
    {browsing && closuresData.result?.error && <div className="panel refresh-warning" role="alert">
      <p>Не удалось загрузить данные о мероприятиях.</p>
      <Button variant="outline" onClick={() => closuresData.refresh()}>Повторить загрузку</Button>
    </div>}
    {browsing && activeData.result?.error && fresh !== undefined && <div className="panel refresh-warning" role="alert">
      <p>Не удалось обновить данные. Показаны брони на {bookingClock(fresh)}.</p>
      <Button variant="outline" onClick={() => activeData.refresh()}>Повторить обновление</Button>
    </div>}
    {screen === 'calendar' && <>
      <div className="calendar-panel panel">
      <div className="month"><Button variant="ghost" className="icon-button" aria-label="Предыдущий месяц" onClick={() => changeMonth(-1)}>
        <ChevronLeft aria-hidden="true" /></Button>
        <strong>{monthDate.toLocaleDateString('ru-RU', {
          month: 'long', year: 'numeric', timeZone: 'UTC',
        })}</strong>
        <Button variant="ghost" className="icon-button" aria-label="Следующий месяц" onClick={() => changeMonth(1)}>
          <ChevronRight aria-hidden="true" /></Button></div>
      <div className="calendar" aria-busy={!calendarData.result}>
        {weekdays.map((weekday) => <span className="weekday" key={weekday}>{weekday}</span>)}
        {Array.from({ length: blanks }, (_, i) => <span key={`blank-${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const date = month + '-' + String(i + 1).padStart(2, '0')
          const load = loads?.find((item) => item.date === date)
          const events = closuresOnDay(closures, date)
          const closed = fullyClosed(events, date)
          return <Button key={date} data-load={loads ? loadLevel(load?.reservations ?? 0) : undefined}
            data-closure={closed ? 'Закрыто' : events.length ? 'Событие' : undefined}
            aria-pressed={date === day} aria-current={date === today() ? 'date' : undefined}
            aria-label={`${dateLabel(date, true)}${loads ? `, броней ${load?.reservations ?? 0}, гостей ${load?.guests ?? 0}` : ''}${closed ? ', бронирование закрыто весь день' : ''}${events.length ? `, мероприятий: ${events.length}` : ''}`}
            onClick={() => setDay(date)}><span className="calendar-date">{i + 1}</span>
            {load && <small>{load.reservations}/{load.guests}</small>}
            {closed ? <Lock size={13} aria-hidden="true" /> : events.length > 0 &&
              <span className="calendar-event-dot" aria-hidden="true" />}
          </Button>
        })}
      </div>
      <div className="calendar-key">
        <span>В ячейках: брони / гости</span>
        <div><span className="calendar-event-dot" aria-hidden="true" /> Мероприятие
          <Lock size={13} aria-hidden="true" /> Закрытый день</div>
      </div>
      <ul className="calendar-legend" aria-label="Количество броней">
        <li><span data-load="low" />1–2</li><li><span data-load="medium" />3–5</li>
        <li><span data-load="high" />6+</li>
      </ul>
      </div>
      {!loads && calendarData.result?.error && <LoadError title="Не удалось загрузить календарь" retry={() => calendarData.refresh()} />}
      <div className="panel stack calendar-summary"><h2>{dateLabel(day)}</h2>
        {loads ? <BookingTotals reservations={currentLoad?.reservations ?? 0} guests={currentLoad?.guests ?? 0} updatedAt={fresh} />
          : !calendarData.result && <small role="status">Загружаем брони…</small>}
        {dayClosures.map((item) => {
          const interval = formatClosure(item, day)
          const allDay = interval === 'Весь день'
          const Icon = allDay ? Lock : CalendarIcon
          return <div key={item.id} className="closure-summary">
            <span><Icon size={16} aria-hidden="true" />{allDay ? 'Бронирование закрыто' : 'Мероприятие'}</span>
            <strong>{item.title}</strong>
            <small>{interval}</small>
            {admin && <Button variant="ghost" onClick={() => editClosure(item)}>Изменить закрытие</Button>}
          </div>
        })}
        <Button variant="primary" className="primary" onClick={() => { setSearch(''); setSearchPhone(''); navigate('day') }}>
          Открыть список</Button></div>
      <Button variant="outline" onClick={() => leave(() => navigate('requests'))}>Заявки</Button>
      {admin && <Button variant="outline" onClick={() => editClosure()}>Закрыть бронирование</Button>}
    </>}
    {screen === 'day' && <>
      {!search && dayClosures.map((item) => <section key={item.id} className="panel stack closure-banner">
        <h2>{item.title}</h2><span>{formatClosure(item, day)}</span>
        {item.comment && <span>{item.comment}</span>}
        <small>Бронирование на этот период недоступно</small>
        {admin && <Button variant="outline" onClick={() => editClosure(item)}>Изменить закрытие</Button>}
      </section>)}
      {!search && entries && <div className="panel stack day-summary">
        <BookingTotals reservations={active.length} guests={active.reduce((count, item) => count + item.count, 0)} updatedAt={fresh} />
      </div>}
      <form className="phone-search" onSubmit={saveSearch}>
        <div className="search-field">
          <SearchIcon />
          <Input aria-label="Поиск по телефону" aria-describedby="phone-search-help" placeholder="Поиск по телефону"
            type="tel" value={searchPhone} onChange={(event) => setSearchPhone(event.target.value)} />
          {searchPhone && <Button type="button" className="icon-button" aria-label="Очистить поиск"
            onClick={clearSearch}><CloseIcon aria-hidden="true" /></Button>}
        </div>
        <Button variant="primary" className="primary" type="submit">Найти</Button>
        <small id="phone-search-help" className="muted">Полный номер или последние 4 цифры</small>
      </form>
      {search && entries && <div className="load-summary muted"><span>Найдено: {entries.length}</span>
        {fresh !== undefined && <span>Обновлено в {bookingClock(fresh)}</span>}</div>}
      {!dayData.result ? <><p role="status">Загружаем брони…</p>
        {[0, 1].map(index => <div key={index} className="panel booking-skeleton" aria-hidden="true"><span /><div><span /><span /></div></div>)}</>
      : !entries ? <LoadError title="Не удалось загрузить брони" retry={() => dayData.refresh()}
        text={search && dayData.result.error === 'Введите полный номер или последние 4 цифры' ? dayData.result.error : undefined} />
      : entries.length ? entries.map((entry) =>
        <BookingRow key={entry.id} entry={entry} showDate={Boolean(search)}
          overlap={search ? undefined : closureWarning(entry, closures)}
          revealed={revealedId === entry.id}
          reveal={(value) => setRevealedId(value ? entry.id : undefined)}
          onOpen={() => { setBooking(entry); navigate('form') }}
          onCall={() => { setRevealedId(undefined); setCallFor(entry.phone) }}
          onStatus={() => { setRevealedId(undefined); setStatusFor(entry) }}
        />) : <section className="panel stack">
          <h2>{search ? 'Ничего не найдено' : 'Бронирований нет'}</h2>
          <p>{search ? 'Проверьте номер телефона и попробуйте снова.' : 'На выбранную дату пока нет броней.'}</p>
        </section>}
      <div className="bottom-action"><Button variant="primary" className="primary" disabled={dayClosed} onClick={() => { setBooking(undefined); navigate('form') }}>
        <Plus size={18} aria-hidden="true" />Новая бронь</Button></div>
    </>}
    {screen === 'form' && <BookingForm key={booking?.id ?? 'new'} api={api} venue={venue}
      initial={booking} day={day} onStatus={setStatusFor}
      onCall={setCallFor}
      onEdit={() => setEditingBooking(true)}
      onReplayOpen={() => setReplayOpened(true)}
      done={(date, saved) => {
        setDay(date); setMonth(date.slice(0, 7)); setSearch(''); setSearchPhone(''); navigate('day')
        setSavedNotice(Boolean(saved))
      }} />}
    {screen === 'settings' && admin && <Administration venue={venue} venues={venues} version={version} request={request} />}
    {screen === 'closure' && admin && <ClosureEditor key={editingClosure?.id ?? 'new'} api={api} day={day}
      initial={editingClosure} done={() => navigate('calendar')} onReopened={() => closuresData.refresh(true)} />}
    {statusFor && <StatusSheet entry={statusFor} pending={pending}
      onClose={() => setStatusFor(undefined)} onSelect={saveStatus} />}
    {callFor && <CallSheet key={callFor} phone={callFor} onClose={() => setCallFor(undefined)} />}
  </>
}

function MetricPair({ first, second }: {
  first: [number | string, string]; second: [number, string]
}) {
  return <dl className="booking-metrics">{[first, second].map(([value, label]) => <div key={label}>
    <dt>{label}</dt><dd>{value}</dd>
  </div>)}</dl>
}

function BookingTotals({ reservations, guests, updatedAt }: {
  reservations: number; guests: number; updatedAt?: number
}) {
  return <><MetricPair first={[reservations, 'Бронирований']} second={[guests, 'Гостей']} />
    {updatedAt !== undefined && <small className="muted">Обновлено в {bookingClock(updatedAt)}</small>}</>
}

function StatusLabel({ status }: { status: Status }) {
  const Icon = statusIcons[status]
  return <><Icon size={16} aria-hidden="true" /><span>{statuses[status]}</span></>
}

function LoadError({ title, retry, text = 'Проверьте соединение и попробуйте снова.' }: {
  title: string; retry: () => void; text?: string
}) {
  return <section className="panel stack load-error" role="alert">
    <CloudOff size={25} aria-hidden="true" />
    <h2>{title}</h2><p>{text}</p>
    <Button variant="outline" onClick={retry}>Повторить загрузку</Button>
  </section>
}

function BookingRow({ entry, showDate, overlap, revealed, reveal, onOpen, onCall, onStatus }: {
  entry: Booking; showDate: boolean; overlap?: number; revealed: boolean; reveal: (value: boolean) => void
  onOpen: () => void; onCall: () => void; onStatus: () => void
}) {
  const row = useRef<HTMLElement>(null)
  const suppressClick = useRef(false)
  const [offset, setOffset] = useState<number>()
  const reduced = useReducedMotion()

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
    <Button className="swipe-action" tabIndex={revealed ? 0 : -1} aria-hidden={!revealed}
      onClick={onStatus}>Статус</Button>
    <motion.article ref={row} className="booking-row" initial={false}
      animate={{ x: offset ?? (revealed ? -revealDistance : 0) }}
      transition={{ duration: offset !== undefined || reduced ? 0 : .17, ease: 'easeOut' }}
      onClickCapture={(event) => {
        if (!suppressClick.current || event.detail === 0) return
        suppressClick.current = false
        event.preventDefault()
        event.stopPropagation()
      }}>
      {showDate && <small className="muted">{dateLabel(entry.date, true)}</small>}
      <Button className="booking-details" onClick={onOpen}>
        <strong className="booking-time">{clock(entry.time)}</strong>
        <span><strong>{entry.name}</strong><small>Гостей: {entry.count}</small>
          <span className="booking-row-phone">{displayPhone(entry.phone)}</span></span>
        <ChevronRight size={18} aria-hidden="true" />
      </Button>
      {entry.comment?.trim() && <div className="booking-row-comment">
        <MessageSquare size={18} aria-hidden="true" /><span>{entry.comment}</span>
      </div>}
      {overlap === 0 && <p className="closure-direct">Бронь в закрытом интервале</p>}
      {overlap !== undefined && overlap > 0 && <div className="closure-warning">
        <strong><TriangleAlert size={16} aria-hidden="true" />Возможное пересечение</strong>
        <small>До мероприятия от времени брони {overlap} мин</small>
      </div>}
      <div className="booking-actions">
        <Button variant="outline" className="call-button" onClick={onCall}><PhoneIcon aria-hidden="true" />Позвонить</Button>
        <Button className={`booking-status ${entry.status}`} onClick={onStatus}><StatusLabel status={entry.status} /></Button>
      </div>
    </motion.article>
  </div>
}

export function CallSheet({ phone, onClose }: { phone: string; onClose: () => void }) {
  const number = useRef<HTMLInputElement>(null)
  const [feedback, setFeedback] = useState('')
  const telegram = window.Telegram?.WebApp
  const target = dialTarget(phone)
  const fallback = browserDialTarget(phone)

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

  return <Sheet className="call-sheet" onClose={onClose}>
    <div className="summary"><SheetTitle>Позвонить</SheetTitle>
      <Button className="icon-button" variant="ghost" aria-label="Закрыть" onClick={onClose}><CloseIcon aria-hidden="true" /></Button></div>
    <Input ref={number} className="phone-number" aria-label="Телефон гостя" readOnly value={displayPhone(phone)} />
    {target && <Button asChild variant="primary" className="primary dial-link"><a href={target}
      target={telegram?.platform === 'ios' ? '_blank' : undefined}
      rel={telegram?.platform === 'ios' ? 'noopener noreferrer' : undefined}>Позвонить</a></Button>}
    {fallback && <Button asChild variant="outline" className="call-button dial-link"><a href={fallback} onClick={(event) => {
      event.preventDefault()
      const url = new URL(fallback, location.origin).href
      if (telegram?.openLink) telegram.openLink(url)
      else window.open(url, '_blank', 'noopener,noreferrer')
    }}>Открыть в браузере</a></Button>}
    <Button variant="outline" className="call-button" onClick={copyNumber}>Скопировать номер</Button>
    {feedback && <small role="status">{feedback}</small>}
  </Sheet>
}

export function StatusSheet({ entry, pending, onClose, onSelect }: {
  entry: Booking; pending: boolean; onClose: () => void; onSelect: (status: Status) => void
}) {
  return <Sheet onClose={() => { if (!pending) onClose() }}>
    <div className="summary"><SheetTitle>Сменить статус</SheetTitle>
      <Button className="icon-button" variant="ghost" aria-label="Закрыть" disabled={pending} onClick={onClose}><CloseIcon aria-hidden="true" /></Button></div>
    {statusEntries.map(([status]) => <Button key={status} disabled={pending}
      aria-pressed={status === entry.status} className={`booking-status ${status}`}
      onClick={() => onSelect(status)}><StatusLabel status={status} /></Button>)}
  </Sheet>
}

const blankBooking = (date: string): Fields => ({ date, time: '', phone: '+7', name: '', count: 2, comment: '' })
const bookingFields = ['date', 'time', 'phone', 'name', 'count', 'comment'] as const
function invalidBookingFields(fields: Fields) {
  return {
    date: !fields.date, time: !fields.time, phone: !normalizeBookingPhone(fields.phone),
    name: !fields.name.trim(), count: !Number.isInteger(fields.count) || fields.count < 1 || fields.count > 999,
    comment: (fields.comment?.length ?? 0) > 2000,
  }
}

export function BookingForm({ api, venue, initial, day, onStatus, onCall, onEdit, onReplayOpen, done }: {
  api: Api; venue: Venue; initial?: Booking; day: string
  onStatus: (booking: Booking) => void
  onCall: (phone: string) => void
  onEdit: () => void
  onReplayOpen: () => void
  done: (date: string, saved?: boolean) => void
}) {
  const [draft, setDraft] = useState<{ fields: Fields; automaticName: boolean }>(() => ({
    fields: initial ? editFields(initial) : blankBooking(day),
    automaticName: false,
  }))
  const { fields, automaticName } = draft
  const phone = normalizeBookingPhone(fields.phone)
  const [slots, setSlots] = useState<string[]>([])
  const [lookup, setLookup] = useState<{ phone: string; guest: Guest }>()
  const guest = lookup?.phone === phone ? lookup?.guest : undefined
  const suggestedName = !automaticName && fields.name.trim() && guest?.name?.trim() !== fields.name.trim()
    ? guest?.name : undefined
  const [history, setHistory] = useState<History[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState(!initial)
  const [base, setBase] = useState(initial)
  const [review, setReview] = useState<Review>()
  const saving = useRef(false)
  const nameEdits = useRef(0)
  const [requestId] = useState(() => crypto.randomUUID())
  const bookingId = base?.id
  const original = base ? editFields(base) : blankBooking(day)
  useProtectForm(editing && mergeFields(original, fields, original).changes.length > 0, pending)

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
    if (!phone || !editing) return
    let active = true
    const nameRevision = nameEdits.current
    const timer = window.setTimeout(() => {
      api.guest(phone).then((data) => {
        if (!active) return
        setLookup({ phone, guest: data })
        const name = data.name
        if (!name || saving.current || nameEdits.current !== nameRevision) return
        setDraft((current) => {
          if (normalizeBookingPhone(current.fields.phone) !== phone ||
            (current.fields.name && !current.automaticName)) return current
          return { fields: { ...current.fields, name }, automaticName: true }
        })
      }, () => { if (active) setLookup(undefined) })
    }, 250)
    return () => { active = false; window.clearTimeout(timer) }
  }, [api, editing, phone])

  function update<K extends keyof Fields>(key: K, value: Fields[K]) {
    const invalid = invalidBookingFields({ ...fields, [key]: value })
    if (!invalid[key] || key === 'date') {
      setFieldErrors(current => ({ ...current, ...(invalid[key] ? {} : { [key]: '' }), ...(key === 'date' ? { time: '' } : {}) }))
    }
    if (key === 'name') nameEdits.current++
    const phoneChanged = key === 'phone' && normalizeBookingPhone(String(value)) !== phone
    if (phoneChanged) setLookup(undefined)
    setDraft((current) => ({
      fields: {
        ...current.fields, [key]: value,
        ...(key === 'date' ? { time: '' } : {}),
        ...(phoneChanged && current.automaticName ? { name: '' } : {}),
      },
      automaticName: current.automaticName && !phoneChanged && key !== 'name',
    }))
    if (key === 'date') setSlots([])
  }

  async function readLatest(snapshot: Review) {
    setReview(snapshot)
    try {
      const remote = await api.booking(snapshot.base.id)
      setReview({ ...snapshot, remote, loadError: undefined })
    } catch (failure) {
      if (failure instanceof BookingApiError && failure.status === 404) setReview({ ...snapshot, deleted: true })
      else setReview({ ...snapshot, loadError: failure instanceof BookingApiError && failure.status !== 0 ? failure.message
        : snapshot.replay ? 'Не удалось загрузить сохранённую бронь. Ваш черновик остался в форме.'
          : 'Не удалось загрузить актуальную бронь. Ваши изменения сохранены в форме.' })
    }
  }

  async function save(expected: Booking | undefined, draft: Fields, automaticName: boolean) {
    if (saving.current) return
    saving.current = true
    setPending(true)
    setError('')
    setFieldErrors({})
    try {
      const result = expected ? await api.update(expected, { fields: draft }) : await api.create(requestId, draft)
      done(result.date, Boolean(expected))
    } catch (failure) {
      if (!expected && failure instanceof BookingCreationReplayError && failure.detail.original.id === requestId) {
        nameEdits.current++
        await readLatest({ base: failure.detail.original, local: draft, choices: {}, automaticName, replay: true })
      } else if (expected && failure instanceof BookingApiError && failure.status === 409 && failure.code === 'version_conflict') {
        await readLatest({ base: expected, local: draft, choices: {}, automaticName })
      } else if (expected && failure instanceof BookingApiError && failure.status === 404) {
        setReview({ base: expected, local: draft, choices: {}, automaticName, deleted: true })
      } else {
        setReview(undefined)
        const fields = failure instanceof BookingApiError ? failure.fields : {}
        const mapped = Object.fromEntries(bookingFields.filter(key => fields[key]).map(key => [key, fields[key]]))
        if (Object.keys(mapped).length) setFieldErrors(mapped)
        if (!Object.keys(mapped).length || Object.keys(fields).some(key => !mapped[key])) setError(message(failure))
      }
    } finally { saving.current = false; setPending(false) }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (review || saving.current) return
    const errors = Object.fromEntries(Object.entries(invalidBookingFields(fields)).filter(([, value]) => value)
      .map(([key]) => [key, fieldMessages[key]]))
    if (Object.keys(errors).length) { setError(''); setFieldErrors(errors); return }
    void save(base, fields, automaticName)
  }

  function confirmMerge() {
    if (!review?.remote || saving.current) return
    const result = mergeFields(review.base, review.local, review.remote, review.choices, review.automaticName)
    if (!result.ready) return
    // Keep the accepted snapshot and its draft together, including on a second conflict.
    setBase(review.remote)
    nameEdits.current++
    const samePhone = normalizeBookingPhone(result.merged.phone) === phone
    if (!samePhone) setLookup(undefined)
    setDraft({ fields: result.merged, automaticName: result.automaticName })
    void save(review.remote, result.merged, result.automaticName)
  }

  function openExisting() {
    if (!review?.replay || !review.remote || saving.current) return
    // Keep the creation snapshot as the edit baseline until RB-01 resolves the draft.
    setBase(review.base)
    onReplayOpen()
    setReview({ ...review, replay: false })
  }

  async function retryRead() {
    if (!review || saving.current) return
    saving.current = true
    setPending(true)
    try { await readLatest({ ...review, loadError: undefined }) }
    finally { saving.current = false; setPending(false) }
  }

  async function remove() {
    if (!initial || !window.confirm('Удалить эту бронь?')) return
    setPending(true)
    try { await api.remove(initial); done(initial.date) }
    catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  const times = [...new Set([...(fields.time ? [fields.time] : []), ...slots])].sort()
  const feedback = (field: typeof bookingFields[number]) => fieldErrors[field] ? {
    'aria-invalid': true, 'aria-describedby': `booking-error-${field}`,
  } : {}
  const fieldError = (field: typeof bookingFields[number]) => fieldErrors[field] &&
    <small id={`booking-error-${field}`} className="field-problem" role="alert">{fieldErrors[field]}</small>
  return <>
    {initial && !editing && <section className="panel booking-profile stack">
      <div className="profile-heading">
        <h2>{initial.name}</h2>
        <p className="muted"><time dateTime={initial.date}>{dateLabel(initial.date, true)} г.</time></p>
        <span className={`booking-status ${initial.status}`}><StatusLabel status={initial.status} /></span>
      </div>
      <MetricPair first={[clock(initial.time), 'Время']} second={[initial.count, 'Гостей']} />
      <div>
        <small className="muted">Телефон</small>
        <p className="profile-phone"><PhoneIcon size={18} aria-hidden="true" /><strong>{displayPhone(initial.phone)}</strong></p>
      </div>
      {initial.comment?.trim() && <div>
        <small className="muted">Комментарий</small>
        <div className="booking-row-comment"><MessageSquare size={18} aria-hidden="true" /><span>{initial.comment}</span></div>
      </div>}
      <Button variant="primary" onClick={() => {
        setBase(initial); setDraft({ fields: editFields(initial), automaticName: false }); setEditing(true); onEdit()
      }}><EditIcon size={17} aria-hidden="true" />Редактировать</Button>
      <div className="profile-actions">
        <Button variant="outline" className="call-button" onClick={() => onCall(initial.phone)}>
          <PhoneIcon aria-hidden="true" />Позвонить</Button>
        <Button variant="outline" onClick={() => onStatus(initial)}>Сменить статус</Button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </section>}
    {editing && <form className="stack edit-form" onSubmit={submit} noValidate>
      <fieldset className="booking-edit-fields stack" disabled={pending || Boolean(review)}>
      <label><span id="booking-date-label">Дата</span><span className="native-picker">
        <span aria-hidden="true"><CalendarIcon />{fields.date
          ? dateLabel(fields.date, true)
          : 'Выберите дату'}</span>
        <Input type="date" aria-labelledby="booking-date-label" required value={fields.date} {...feedback('date')}
          onChange={(event) => update('date', event.target.value)} />
      </span></label>{fieldError('date')}
      <label>Время<NativeSelect required value={fields.time} {...feedback('time')} onChange={(event) => update('time', event.target.value)}>
        <option value="">Выберите время</option>{times.map((item) => <option key={item}>{item}</option>)}
      </NativeSelect></label>{fieldError('time')}
      <label>Телефон<Input type="tel" required maxLength={32} value={fields.phone} {...feedback('phone')}
        onChange={(event) => update('phone', event.target.value)} /></label>{fieldError('phone')}
      {guest && (guest.visits > 0 || guest.no_shows.length > 0 || guest.comments.length > 0) &&
        <div className="panel stack guest-panel">
          {guest.name && <strong>{guest.name}</strong>}
          <span>Визитов: {guest.visits} · Неявок: {guest.no_shows.length}</span>
          {guest.no_shows.length >= 2 && <Badge className="status no_show">
            {guest.no_shows.length} {noShowNoun[plural.select(guest.no_shows.length)] ?? 'неявок'}
          </Badge>}
          {!!guest.no_shows.length && <Disclosure title="История неявок">
            <ul>{guest.no_shows.map((item) => <li key={item.id}>
              {venue.name} · {dateLabel(item.date, true)} · {clock(item.time)}
            </li>)}</ul></Disclosure>}
          {!!guest.comments.length && <Disclosure title="Прошлые комментарии">
            <ul>{guest.comments.map((item) => <li key={item.id}>
              {dateLabel(item.date, true)} · {item.comment}
            </li>)}</ul></Disclosure>}
        </div>}
      <label>Имя гостя<Input required maxLength={160} value={fields.name} {...feedback('name')}
        onChange={(event) => update('name', event.target.value)} /></label>{fieldError('name')}
      {suggestedName && <div className="panel guest-name-suggestion">
        <p role="status">В базе найдено другое имя: <strong>{suggestedName}</strong></p>
        <Button type="button" variant="outline" onClick={() => {
          nameEdits.current++
          setFieldErrors(current => ({ ...current, name: '' }))
          setDraft((current) => ({ fields: { ...current.fields, name: suggestedName }, automaticName: true }))
        }}>Использовать имя из базы</Button>
      </div>}
      <label>Количество гостей<Input type="number" required min={1} max={999} value={fields.count || ''} {...feedback('count')}
        onChange={(event) => update('count', Number(event.target.value))} /></label>{fieldError('count')}
      <label>Комментарий<Textarea maxLength={2000} value={fields.comment ?? ''} {...feedback('comment')}
        onChange={(event) => update('comment', event.target.value)} /></label>{fieldError('comment')}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="bottom-action"><Button type="submit" variant="primary" className="primary" disabled={pending}>
        {pending ? 'Сохраняем…' : 'Сохранить'}</Button></div>
      </fieldset>
    </form>}
    {review?.replay && <BookingCreationConflict review={review} pending={pending}
      open={openExisting} close={() => setReview(undefined)} retry={retryRead} />}
    {review && !review.replay && <BookingConflict review={review} pending={pending}
      choose={(key, side) => setReview({ ...review, choices: { ...review.choices, [key]: side } })}
      close={() => setReview(undefined)} confirm={confirmMerge} retry={retryRead}
      leave={() => done(day)} />}
    {bookingId && <Disclosure className={editing ? 'panel' : 'panel profile-history'} title="История изменений">
      <ul className="history-list">{history.map((event, index) => <li key={`${event.occurred_at}-${index}`}>
        <h3>{event.action === 'created' ? 'Бронь создана' : event.action === 'deleted' ? 'Бронь удалена' :
          event.after.status === 'confirmed' && event.before.status !== 'confirmed' ? 'Бронь подтверждена' :
            event.after.status !== event.before.status ? statuses[event.after.status as Status] : 'Бронь изменена'}</h3>
        <strong>{event.actor_name || 'Сотрудник'}</strong>
        {event.actor_username && <small>@{event.actor_username}</small>}
        <time dateTime={event.occurred_at}>{bookingHistoryDate(event.occurred_at)}</time>
      </li>)}</ul></Disclosure>}
    {initial && !editing && <Button variant="destructive" disabled={pending} onClick={remove}>
      <Trash2 size={17} aria-hidden="true" />Удалить бронь</Button>}
  </>
}
