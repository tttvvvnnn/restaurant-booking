import { InsightsState, useInsights } from './DesktopInsights'
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import type { Venue } from './api'
import { Administration } from './Administration'
import { BookingForm, CallSheet, StatusSheet, closureWarning, closuresOnDay, fullyClosed, statusEntries, statuses, today } from './Bookings'
import { ClosureEditor, formatClosure } from './ClosureEditor'
import { venueApi, type Booking, type BookingCall, type Closure, type Status } from './bookingApi'
import { displayPhone, loadLevel } from './bookingActions'
import { bookingDateLabel } from './bookingDates'
import { useLeaveForm } from './FormProtection'
import { useLiveData } from './useLiveData'
import { WebsiteRequests } from './WebsiteRequests'

export type WorkSection = 'overview' | 'calendar' | 'bookings' | 'requests' | 'closures' | 'settings'
type Api = ReturnType<typeof venueApi>
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const activeBooking = (entry: Booking) => ['new', 'confirmed', 'arrived'].includes(entry.status)
const clock = (value: string) => value.slice(0, 5)
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось выполнить действие.'
const monthTitle = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric', timeZone: 'UTC' })

function offsetMonth(month: string, offset: number) {
  const [year, value] = month.split('-').map(Number)
  return new Date(Date.UTC(year, value - 1 + offset, 1)).toISOString().slice(0, 7)
}

function Heading({ title, detail, action }: { title: string; detail: string; action?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1><p>{detail}</p></div>{action}</div>
}

function LoadError({ error, retry }: { error: string; retry: () => void }) {
  return <div className="desk-error" role="alert"><p>{error}</p>
    <button className="secondary" onClick={retry}>Повторить</button>
  </div>
}

function BookingTable({ rows, showDate, closures = [], edit, changeStatus, selected }: {
  rows: Booking[]; showDate?: boolean; closures?: Closure[]; selected?: string
  edit: (booking: Booking) => void; changeStatus?: (booking: Booking) => void
}) {
  if (!rows.length) return <p className="desk-empty">Бронирований нет.</p>
  return <div className="desk-table-scroll"><table className="desk-table">
    <thead><tr>{showDate && <th>Дата</th>}<th>Время</th><th>Гость</th><th>Гостей</th><th>Статус</th></tr></thead>
    <tbody>{rows.map(row => {
      const warning = closureWarning(row, closures)
      return <tr key={row.id} className={row.id === selected ? 'desk-selected' : undefined}>
        {showDate && <td>{bookingDateLabel(row.date)}</td>}
        <td>{clock(row.time)}</td>
        <td><button className="desk-booking-link" onClick={() => edit(row)}>{row.name}</button>
          <small>{displayPhone(row.phone)}</small>
          {warning !== undefined && <small className="desk-warning">
            {warning ? 'До закрытия: ' + warning + ' мин' : 'Попадает в закрытие'}
          </small>}
        </td>
        <td>{row.count}</td>
        <td>{changeStatus
          ? <button className={'booking-status ' + row.status} aria-label={'Сменить статус: ' + row.name}
            onClick={() => changeStatus(row)}>{statuses[row.status]}</button>
          : <span className={'booking-status ' + row.status}>{statuses[row.status]}</span>}</td>
      </tr>
    })}</tbody>
  </table></div>
}

function Overview({ api, venue, requests, openBooking, create, request, go, admin }: {
  api: Api; venue: Venue; request: BookingCall; go: (section: 'calendar' | 'analytics' | 'bookings', date: string, status?: Status) => void; admin?: boolean; requests: (id?: string) => void; openBooking: (booking: Booking) => void; create: () => void
}) {
  const summary = useInsights<{
    date: string; metrics: Record<string, number>; previous: number; pending: number; new: number;
    overdue: string[]; hours: [number, number, number, number][]; schedule: { opens: string; closes: string } | null;
    closures: { id: string; title: string; starts_at: string; ends_at: string; all_day: boolean }[]
  }>(request, 'overview', new URLSearchParams({ venues: venue.id }))
  const workday = summary.result?.data
  const date = workday?.date ?? today()
  const loadBookings = useCallback(async (signal: AbortSignal) => {
    const current = new Date().toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })
    const entries = (await api.day(date, signal)).filter(activeBooking)
    return { entries, upcoming: entries.filter(row => row.status !== 'arrived' && clock(row.time) >= current) }
  }, [api, date])
  const loadFuture = useCallback(async (signal: AbortSignal) => {
    const month = date.slice(0, 7)
    const future = (await api.calendar(month, signal)).find(row => row.date > date && row.reservations > 0) ??
      (await api.calendar(offsetMonth(month, 1), signal)).find(row => row.reservations > 0)
    return {
      nextDay: future?.date,
      next: future ? (await api.day(future.date, signal)).filter(row => row.status === 'new' || row.status === 'confirmed') : [],
    }
  }, [api, date])
  const bookings = useLiveData(date, loadBookings)
  const queue = useLiveData(venue.id, useCallback(signal => api.websiteRequests(5, 0, 'active', '', signal), [api]))
  const data = bookings.result?.data
  const shouldLoadFuture = data?.upcoming.length === 0
  const future = useLiveData(shouldLoadFuture ? date : undefined, loadFuture)
  const next = shouldLoadFuture ? future.result?.data?.next : data?.upcoming
  const nextDay = future.result?.data?.nextDay
  const list = queue.result?.data
  const metrics = [
    ['Брони сегодня', workday?.metrics.planned],
    ['Гостей по броням', workday?.metrics.guests],
        ['Новые заявки', workday?.new],
    ['Отменено', workday?.metrics.cancelled],
    ['Гости пришли', workday?.metrics.arrived],
    ['Неявки', workday?.metrics.no_show],
    ['Ближайшая бронь', next?.[0] ? clock(next[0].time) : undefined],
  ] as const
  return <>
    <Heading title="Обзор" detail={venue.name + ' · ' + bookingDateLabel(date, true)}
      action={<button className="primary" onClick={create}><Plus size={16} />Новая бронь</button>} />
    <div className="insights-toolbar">
      <button className="secondary" onClick={() => go('calendar', date)}>Календарь</button>
      <button className="secondary" onClick={() => requests()}>Очередь заявок</button>
      {admin && <button className="secondary" onClick={() => go('analytics', date)}>Аналитика</button>}
    </div>
    <InsightsState result={summary.result} retry={summary.refresh} />
    <div className="desk-metrics insights-metrics">
      {metrics.map(([caption, value]) => <section key={caption} className="desk-card">
                <button className="desk-booking-link" onClick={() => {
          if (caption === 'Новые заявки') requests()
          else go('bookings', caption === 'Ближайшая бронь' ? nextDay ?? date : date,
            caption === 'Отменено' ? 'cancelled' : caption === 'Гости пришли' ? 'arrived' : caption === 'Неявки' ? 'no_show' : undefined)
        }}>{caption}</button><strong>{value ?? '—'}</strong>
      </section>)}
    </div>
    <div className="desk-columns">
      <section className="desk-card">
        <h2>Ближайшие бронирования{nextDay && ' · ' + bookingDateLabel(nextDay)}</h2>
        {bookings.result?.error && <LoadError error={bookings.result.error} retry={bookings.refresh} />}
        {future.result?.error && <LoadError error={future.result.error} retry={future.refresh} />}
        {next ? <BookingTable rows={next.slice(0, 5)} edit={openBooking} />
          : (!bookings.result || (shouldLoadFuture && !future.result)) && <p role="status">Загружаем брони…</p>}
      </section>
      <section className="desk-card">
                <h2>Заявки, требующие внимания</h2>
        {workday && <p>{workday.pending} ожидают обработки · {workday.overdue.length} просрочено</p>}
        {workday?.overdue.length ? <button className="desk-booking-link"
          onClick={() => requests(workday.overdue[0])}>Открыть первую просроченную заявку</button> : null}
        {queue.result?.error && <LoadError error={queue.result.error} retry={queue.refresh} />}
        {list ? list.entries.length ? <ul className="desk-list">
          {list.entries.map(row => <li key={row.id}>
            <button className="desk-booking-link" onClick={() => requests(row.id)}>{row.name}</button>
            <small>{bookingDateLabel(row.date)} · {clock(row.time)} · Гостей: {row.count}</small>
          </li>)}
        </ul> : <p className="desk-empty">Ожидающих заявок нет.</p>
          : !queue.result && <p role="status">Загружаем заявки…</p>}
        <button className="secondary" onClick={() => requests()}>Открыть заявки</button>
      </section>
    </div>
    {workday && <div className="desk-columns">
      <section className="desk-card"><h2>События и ограничения</h2>
        <p>{workday.schedule ? clock(workday.schedule.opens) + '–' + clock(workday.schedule.closes) : 'Нет смены, начинающейся сегодня'}</p>
        <ul className="desk-list">{workday.closures.map(row => <li key={row.id}>{row.title}
          <small>{row.all_day ? 'Весь день' : row.starts_at.slice(11, 16) + '–' + row.ends_at.slice(11, 16)}</small></li>)}</ul>
      </section>
      <section className="desk-card"><h2>Бронирования по времени</h2>
        <ul className="desk-list">{workday.hours.slice().sort((a, b) => a[1] - b[1]).map(([, hour, count]) =>
          <li key={hour}>{hour}:00 <meter min={0} max={Math.max(...workday.hours.map(row => row[2]), 1)} value={count} /> {count}</li>)}</ul>
        <p>{workday.metrics.planned - workday.previous > 0 ? '+' : ''}{workday.metrics.planned - workday.previous} к тому же дню прошлой недели</p>
      </section>
    </div>}
  </>
}

function MonthControls({ month, change, now }: { month: string; change: (month: string) => void; now?: () => void }) {
  return <div className="desk-toolbar desk-month">
    <button className="secondary" aria-label="Предыдущий месяц" onClick={() => change(offsetMonth(month, -1))}><ChevronLeft size={16} /></button>
    <strong>{monthTitle.format(new Date(month + '-01T12:00Z'))}</strong>
    <button className="secondary" aria-label="Следующий месяц" onClick={() => change(offsetMonth(month, 1))}><ChevronRight size={16} /></button>
    {now && <button className="secondary" onClick={now}>Сегодня</button>}
  </div>
}

function Calendar({ api, venue, day, month, choose, change, closures, admin, openList, openClosures }: {
  api: Api; venue: Venue; day: string; month: string; choose: (value: string) => void; change: (value: string) => void
  closures: ReturnType<typeof useLiveData<Closure[]>>; admin: boolean; openList: () => void; openClosures: () => void
}) {
  const calendar = useLiveData(month, useCallback(signal => api.calendar(month, signal), [api, month]))
  const loads = calendar.result?.data
  const events = closures.result?.data ?? []
  const [year, value] = month.split('-').map(Number)
  const blanks = (new Date(Date.UTC(year, value - 1, 1)).getUTCDay() + 6) % 7
  const days = new Date(Date.UTC(year, value, 0)).getUTCDate()
  const load = loads?.find(row => row.date === day)
  const todayKey = today()
  const todayEvents = closuresOnDay(events, day)
  return <>
    <Heading title="Календарь бронирований" detail={venue.name + ' · загрузка, события и закрытия'} />
    <div className="desk-columns">
      <section className="desk-card">
        <MonthControls month={month} change={change} now={() => choose(todayKey)} />
        {calendar.result?.error && <LoadError error={calendar.result.error} retry={calendar.refresh} />}
        {closures.result?.error && <LoadError error={closures.result.error} retry={closures.refresh} />}
        {!calendar.result && <p role="status">Загружаем календарь…</p>}
        <div className="desk-calendar" aria-busy={!calendar.result || !closures.result}>
          {weekdays.map(name => <span className="desk-weekday" key={name}>{name}</span>)}
          {Array.from({ length: blanks }, (_, i) => <span key={'blank' + i} aria-hidden="true" />)}
          {Array.from({ length: days }, (_, i) => {
            const date = month + '-' + String(i + 1).padStart(2, '0')
            const reservations = loads?.find(row => row.date === date)?.reservations ?? 0
            const intervals = closuresOnDay(events, date)
            return <button key={date} data-load={loadLevel(reservations)}
              aria-label={bookingDateLabel(date, true)} aria-pressed={date === day}
              aria-current={date === todayKey ? 'date' : undefined} onClick={() => choose(date)}>
              <strong>{i + 1}</strong>{reservations > 0 && <small>Броней: {reservations}</small>}
              {intervals.length > 0 && <small className="desk-warning" title={intervals.map(item => item.title).join(', ')}>
                {fullyClosed(intervals, date) ? 'Закрыто' : intervals[0].title}
              </small>}
            </button>
          })}
        </div>
      </section>
      <section className="desk-card">
        <h2>{bookingDateLabel(day, true)}</h2>
        {loads && <p>Броней: {load?.reservations ?? 0} · Гостей: {load?.guests ?? 0}</p>}
        <ul className="desk-list">
          {todayEvents.map(item => <li key={item.id}><strong>{item.title}</strong><small>{formatClosure(item, day)}</small></li>)}
        </ul>
        <div className="desk-toolbar">
          <button className="primary" onClick={openList}>Список броней</button>
          {admin && <button className="secondary" onClick={openClosures}>Управлять закрытиями</button>}
        </div>
      </section>
    </div>
  </>
}

export function DesktopWorkspace({ venue, venues, admin, section, request, selectSection, version, entity }: {
  venue: Venue; venues: Venue[]; admin: boolean; section: WorkSection; request: BookingCall
  selectSection: (section: WorkSection | 'analytics') => void; version?: string
  entity?: { kind: 'booking' | 'request'; id: string }
}) {
  const api = useMemo(() => venueApi(venue.id, request), [venue.id, request])
  const [day, setDay] = useState(today)
  const [month, setMonth] = useState(() => today().slice(0, 7))
  const [search, setSearch] = useState('')
  const [phone, setPhone] = useState('')
  const [statusFilter, filterStatus] = useState<Status | ''>('')
  const [editor, setEditor] = useState<Booking | 'new'>()
  const [requestId, setRequestId] = useState(entity?.kind === 'request' ? entity.id : undefined)
  const [closure, setClosure] = useState<Closure | 'new'>()
  const [status, setStatus] = useState<Booking>()
  const [call, setCall] = useState<string>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const leave = useLeaveForm()
  useEffect(() => {
    if (entity?.kind !== 'booking') return
    let active = true
    void api.booking(entity.id).then(entry => {
      if (!active) return
      setDay(entry.date)
      setMonth(entry.date.slice(0, 7))
      setEditor(entry)
    }).catch(failure => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api, entity])

  const list = useLiveData(section === 'bookings' ? (search ? 'search:' + search : day) : undefined,
    useCallback(signal => search ? api.search(search, signal) : api.day(day, signal), [api, day, search]))
  const closures = useLiveData(section === 'calendar' || section === 'bookings' || (admin && section === 'closures') ? month : undefined,
    useCallback(signal => api.closures(month, signal), [api, month]))
  const events = closures.result?.data ?? []
  const dayEvents = closuresOnDay(events, day)
  const bookings = list.result?.data
  const shown = bookings?.filter(item => !statusFilter || item.status === statusFilter)

  function choose(date: string) {
    setDay(date)
    setMonth(date.slice(0, 7))
  }

  function clearSearch() {
    setPhone('')
    setSearch('')
  }

  function create(date = day) {
    choose(date)
    clearSearch()
    filterStatus('')
    setEditor('new')
    selectSection('bookings')
  }

  function edit(entry: Booking, preserveSearch = false) {
    if (!preserveSearch) {
      clearSearch()
      filterStatus('')
    }
    choose(entry.date)
    setEditor(entry)
    selectSection('bookings')
  }

  async function saveStatus(next: Status) {
    if (!status || pending) return
    setPending(true)
    setError('')
    try {
      const updated = await api.update(status, { status: next })
      list.update(rows => rows.map(item => item.id === updated.id ? updated : item))
      if (editor !== 'new' && editor?.id === updated.id) setEditor(updated)
      setStatus(undefined)
    } catch (failure) {
      setError(message(failure))
      setStatus(undefined)
    } finally { list.refresh(true); setPending(false) }
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault()
    const value = phone.trim()
    leave(() => {
      setEditor(undefined)
      if (value === search) list.refresh()
      else setSearch(value)
    })
  }

  return <div className="desk-work">
    {error && <div role="alert" className="notice">{error}</div>}
    {section === 'overview' && <Overview api={api} venue={venue} openBooking={edit} request={request} admin={admin}
      go={(next, date, filter) => { choose(date); clearSearch(); filterStatus(filter ?? ''); selectSection(next) }}
      create={() => create(today())} requests={id => { setRequestId(id); selectSection('requests') }} />}
    {section === 'calendar' && <Calendar api={api} venue={venue} day={day} month={month} choose={choose}
      change={value => choose(value + '-01')} closures={closures} admin={admin}
      openList={() => { clearSearch(); setEditor(undefined); selectSection('bookings') }}
      openClosures={() => { setClosure(undefined); selectSection('closures') }} />}
    {section === 'bookings' && <>
      <Heading title="Бронирования" detail={venue.name + ' · ' + (search ? 'поиск по телефону' : bookingDateLabel(day, true))}
        action={<button className="primary" disabled={!search && fullyClosed(dayEvents, day)}
          onClick={() => leave(() => create())}><Plus size={16} />Новая бронь</button>} />
      <form className="desk-toolbar" onSubmit={submitSearch}>
        <input aria-label="Дата бронирования" type="date" value={day} required onChange={event => {
          const value = event.target.value
          if (value) leave(() => { choose(value); clearSearch(); setEditor(undefined) })
        }} />
        <select aria-label="Статус бронирования" value={statusFilter} onChange={event => filterStatus(event.target.value as Status | '')}>
          <option value="">Все статусы</option>
          {statusEntries.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
        <input type="tel" value={phone} placeholder="Телефон или последние 4 цифры" aria-label="Поиск по телефону"
          onChange={event => setPhone(event.target.value)} />
        <button className="secondary" type="submit">Найти</button>
        {search && <button className="secondary" type="button" onClick={() => leave(() => { clearSearch(); setEditor(undefined) })}>Сбросить поиск</button>}
      </form>
      <div className={editor ? 'desk-columns' : ''}>
        <section className="desk-card">
          <h2>{search ? 'Результаты поиска' : 'Брони на день'}</h2>
          {list.result?.error && <LoadError error={list.result.error} retry={list.refresh} />}
          {closures.result?.error && <LoadError error={closures.result.error} retry={closures.refresh} />}
          {!search && dayEvents.map(item => <p key={item.id} className="desk-warning">{item.title} · {formatClosure(item, day)}</p>)}
          {shown ? <BookingTable rows={shown} showDate={Boolean(search)} closures={search ? [] : events}
            selected={editor && editor !== 'new' ? editor.id : undefined}
            edit={entry => leave(() => edit(entry, true))} changeStatus={entry => leave(() => setStatus(entry))} />
            : !list.result && <p role="status">Загружаем брони…</p>}
          {bookings && <p className="desk-totals">Показано {shown?.length ?? 0} из {bookings.length}
            {!search && ' · Гостей: ' + bookings.filter(activeBooking).reduce((sum, row) => sum + row.count, 0)}</p>}
        </section>
        {editor && <section className="desk-card desk-editor" aria-label="Карточка брони">
          <div className="desk-detail-heading"><h2>{editor === 'new' ? 'Новая бронь' : 'Карточка брони'}</h2>
            <button className="secondary" onClick={() => leave(() => setEditor(undefined))}>Закрыть</button></div>
          <BookingForm key={editor === 'new' ? 'new' : editor.id + ':' + editor.version} api={api} venue={venue}
            initial={editor === 'new' ? undefined : editor} day={day}
            onStatus={setStatus} onCall={setCall} onEdit={() => {}} onReplayOpen={() => {}}
            done={date => { choose(date); clearSearch(); setEditor(undefined); list.refresh(true) }} />
        </section>}
      </div>
    </>}
    {section === 'requests' && <WebsiteRequests key={requestId ?? 'queue'} desktop api={api} venueId={venue.id}
      venueName={venue.name} initialRequestId={requestId} onBack={() => selectSection('overview')}
      onCalendar={date => { choose(date); selectSection('calendar') }} onBooking={entry => edit(entry)} />}
    {section === 'closures' && admin && <>
      <Heading title="Закрытия бронирования" detail={venue.name + ' · действующие интервалы и мероприятия'}
        action={<button className="primary" onClick={() => leave(() => setClosure('new'))}><Plus size={16} />Новое закрытие</button>} />
      <div className={closure ? 'desk-columns' : ''}>
        <section className="desk-card">
          <MonthControls month={month} change={value => leave(() => { choose(value + '-01'); setClosure(undefined) })} />
          {!closures.result && <p role="status">Загружаем закрытия…</p>}
          {closures.result?.error && <LoadError error={closures.result.error} retry={closures.refresh} />}
          {closures.result?.data?.length === 0 && <p className="desk-empty">В этом месяце закрытий нет.</p>}
          <ul className="desk-list">{events.map(item => <li key={item.id}>
            <strong>{item.title}</strong>
            <small>{bookingDateLabel(item.starts_at.slice(0, 10), true)} · {formatClosure(item, item.starts_at.slice(0, 10))}</small>
            <button className="secondary" onClick={() => leave(() => setClosure(item))}>Изменить</button>
          </li>)}</ul>
        </section>
        {closure && <section className="desk-card desk-editor">
          <div className="desk-detail-heading"><h2>{closure === 'new' ? 'Новое закрытие' : closure.title}</h2>
            <button className="secondary" onClick={() => leave(() => setClosure(undefined))}>Закрыть</button></div>
          <ClosureEditor key={closure === 'new' ? 'new' : closure.id} api={api} day={day}
            initial={closure === 'new' ? undefined : closure}
            done={() => { setClosure(undefined); closures.refresh(true) }} onReopened={() => closures.refresh(true)} />
        </section>}
      </div>
    </>}
    {section === 'settings' && admin && <>
      <Heading title="Настройки бронирования" detail={venue.name + ' · график и уведомления'} />
      <Administration venue={venue} venues={venues} version={version} request={request} desktop />
    </>}
    {status && <StatusSheet entry={status} pending={pending} onClose={() => setStatus(undefined)} onSelect={saveStatus} />}
    {call && <CallSheet key={call} phone={call} onClose={() => setCall(undefined)} />}
  </div>
}
