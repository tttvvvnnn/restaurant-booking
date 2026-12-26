import { useCallback, useEffect, useRef, useState } from 'react'
import { Bell } from 'lucide-react'
import type { Venue } from './api'
import type { BookingCall } from './bookingApi'
import { useLiveData } from './useLiveData'

type Metrics = Record<string, number | null>
type Cell = [number, number, number, number]
type Report = {
  metrics?: Metrics; daily?: [string, number, number, number, number][]; heat?: Cell[]
  sizes?: Metrics; statuses?: Metrics; distribution?: Metrics; received?: number; processed?: number; linked?: number; arrived?: number
}
type Result = { name: string; start: string; end: string; data: Report; previous: Report | null }
type EventRow = {
  key: string; at: string; kind: string; venue: string; actor?: string; display_name?: string
  action: string; object_id?: string; description?: string; read?: boolean
}
type Feed = { unread: number; entries: EventRow[] }
type Audit = { entries: EventRow[]; more: boolean; people: { id: string; name: string }[]; actions: string[] }
const labels: Record<string, string> = {
  created: 'Создано', planned: 'Запланировано', guests: 'Гости по броням', party: 'Размер компании',
  cancelled: 'Отменено', cancellation_rate: 'Доля отмен, %', arrived: 'Гости пришли', no_show: 'Неявки',
  no_show_rate: 'Доля неявок, %', lead_hours: 'До времени визита, ч', received: 'Получено',
  pending: 'Ожидают обработки', confirmed: 'Подтверждено', rejected: 'Отклонено', linked: 'Создано броней',
  processed: 'Обработано', restored: 'Восстановлено', overdue: 'Просрочено', conversion: 'Конверсия в бронь, %',
  first_minutes: 'До первой обработки, мин', confirm_minutes: 'До подтверждения, мин', unique: 'Уникальные гости',
  new: 'Новые', repeat: 'Повторные', repeat_rate: 'Доля повторных, %', frequency: 'Броней на гостя',
  interval: 'Интервал между бронями, дн.', updated: 'Изменено', deleted: 'Удалено', restore: 'Восстановлено',
  reject: 'Отклонено', settings: 'Изменение настроек', delivery_failed: 'Ошибка доставки', expired: 'Истёк срок',
  unreachable: 'Не удалось связаться', activate: 'Активировано', deactivate: 'Деактивировано',
}
const settingsLabels: Record<string, string> = {
  hours: 'график', step: 'шаг бронирования', chat_id: 'чат для уведомлений',
  digest_at: 'время сводки', reminder_minutes: 'время напоминания', booking_notifications: 'уведомления',
}
const kinds: Record<string, string> = { booking: 'Бронь', request: 'Заявка', intake: 'Заявка', closure: 'Закрытие', settings: 'Настройки' }
const eventNames: Record<string, string> = {
  'booking:created': 'Новая бронь', 'booking:updated': 'Бронь изменена',
  'booking:cancelled': 'Бронь отменена', 'booking:deleted': 'Бронь удалена',
  'intake:received': 'Новая заявка с сайта', 'intake:overdue': 'Заявка ожидает обработки',
}
const eventName = (event: EventRow) => eventNames[event.kind + ':' + event.action] ?? labels[event.action] ?? event.action
const periods = {
  today: 'Сегодня', yesterday: 'Вчера', '7d': 'Последние 7 дней', week: 'Текущая неделя',
  last_week: 'Предыдущая неделя', month: 'Текущий месяц', last_month: 'Предыдущий месяц',
  '30d': 'Последние 30 дней', year: 'Текущий год', custom: 'Свои даты',
}
const days = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const number = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 })
const value = (x: number | null | undefined) => x == null ? '—' : number.format(x)

export function useInsights<T>(request: BookingCall, resource: string, params: URLSearchParams, enabled = true) {
  const url = '/desktop/' + resource + '?' + params
  return useLiveData(enabled ? url : undefined, useCallback(signal => request<T>(url, 'GET', undefined, signal), [request, url]))
}

export function InsightsState({ result, retry }: {
  result?: { error?: string; data?: unknown; updatedAt?: number }; retry: () => void
}) {
  if (result?.error) return <div className="desk-error" role="alert">
    {result.error}{result.updatedAt && ' · Данные на ' + new Date(result.updatedAt).toLocaleTimeString('ru')}
    <button className="secondary" onClick={retry}>Повторить</button>
  </div>
  if (!result) return <p role="status">Загружаем данные…</p>
  return null
}

function MetricsGrid({ metrics, previous }: { metrics: Metrics; previous?: Metrics }) {
  return <div className="desk-metrics insights-metrics">{Object.entries(metrics).map(([key, n]) => {
    const before = previous?.[key]
    const delta = n != null && before != null ? n - before : null
    return <section className="desk-card" key={key}>
      <p>{labels[key] ?? key}</p><strong title={n == null ? 'Недостаточно данных для расчёта' : undefined}>{value(n)}</strong>
      {delta != null && <small>{delta > 0 ? '+' : ''}{value(delta)} к предыдущему периоду</small>}
    </section>
  })}</div>
}

function Breakdown({ title, data }: { title: string; data?: Metrics }) {
  return <section className="desk-card"><h2>{title}</h2>
    {data && Object.keys(data).length ? <ul className="desk-list">{Object.entries(data).map(([key, n]) =>
      <li key={key}>{labels[key] ?? key}<strong>{value(n)}</strong></li>)}</ul> : <p className="desk-empty">Нет данных.</p>}
  </section>
}

function Heatmap({ cells, guest }: { cells: Cell[]; guest: boolean }) {
  const index = guest ? 3 : 2
  const byCell = new Map(cells.map(cell => [cell[0] + ':' + cell[1], cell[index]]))
  const peak = Math.max(1, ...byCell.values())
  const hours = Array.from({ length: 24 }, (_, i) => i)
  return <div className="insights-scroll"><table className="insights-heat"><caption>Распределение по дням недели и часам</caption>
    <thead><tr><th scope="col">День</th>{hours.map(hour => <th key={hour} scope="col">{hour}</th>)}</tr></thead>
    <tbody>{days.map((day, i) => <tr key={day}><th scope="row">{day}</th>{hours.map(hour => {
      const n = byCell.get(i + 1 + ':' + hour) ?? 0
      return <td key={hour} tabIndex={0} title={day + ', ' + hour + ':00 · ' + n}
        style={{ backgroundColor: 'rgba(25,77,43,' + 0.26 * n / peak + ')' }}>{n || '·'}</td>
    })}</tr>)}</tbody></table></div>
}

export function DesktopAnalytics({ request, venue, venues }: { request: BookingCall; venue: Venue; venues: Venue[] }) {
  const [period, setPeriod] = useState('7d')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [mode, setMode] = useState('current')
  const [compare, setCompare] = useState(true)
  const [view, setView] = useState('bookings')
  const [heatGuests, setHeatGuests] = useState(false)
  const ids = mode === 'current' ? venue.id : venues.map(v => v.id).join(',')
  const custom = period === 'custom'
  const ready = !custom || Boolean(start && end && start <= end)
  const report = useInsights<Result[]>(request, 'analytics', new URLSearchParams({
    venues: ids, period, view, compare: String(compare), ...(custom && start && end ? { start, end } : {}),
  }), ready)
  return <div className="desk-work">
    <h1>Аналитика</h1>
    <div className="insights-toolbar">
      <label>Период<select value={period} onChange={e => setPeriod(e.target.value)}>
        {Object.entries(periods).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>
      {custom && <><label>Начало<input type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>Конец<input type="date" value={end} onChange={e => setEnd(e.target.value)} /></label></>}
      <label>Заведения<select value={mode} onChange={e => setMode(e.target.value)}>
        <option value="current">Текущее заведение</option>
        {venues.length > 1 && <><option value="all">Оба заведения</option><option value="compare">Сравнить заведения</option></>}
      </select></label>
      <label className="insights-check"><input type="checkbox" checked={compare} onChange={e => setCompare(e.target.checked)} />
        Сравнить с предыдущим периодом</label>
    </div>
    <div className="insights-toolbar" aria-label="Вид аналитики">{Object.entries({
      bookings: 'Бронирования', requests: 'Заявки с сайтов', guests: 'Гости',
    }).map(([key, text]) => <button key={key} className={view === key ? 'primary' : 'secondary'}
      aria-pressed={view === key} onClick={() => setView(key)}>{text}</button>)}</div>
    {ready ? <InsightsState result={report.result} retry={report.refresh} /> : <p>Выберите начало и конец периода.</p>}
    <div className={mode === 'compare' ? 'insights-compare' : undefined}>{report.result?.data?.map(result => {
      const { name, start, end, data, previous } = result
      const numeric = (report: Report): Metrics => Object.fromEntries(Object.entries<unknown>(report)
        .filter((entry): entry is [string, number | null] => entry[1] == null || typeof entry[1] === 'number'))
      const metrics = data.metrics ?? numeric(data)
      return <section className="desk-work" key={name}>
        <h2>{name} · {start} — {end}</h2>
        <p>{view === 'bookings' ? 'Созданные брони считаются по дате создания, остальные показатели — по дате брони. Доля неявок считается по броням с отмеченной явкой или неявкой.'
          : view === 'requests' ? 'Заявки отобраны по дате получения. Время обработки считается по зарегистрированным действиям, срок реакции — по рабочему графику.'
            : 'Гости определяются по истории бронирований в выбранном заведении. Частота и интервал относятся к бронированиям.'}</p>
        <MetricsGrid metrics={metrics} previous={previous ? previous.metrics ?? numeric(previous) : undefined} />
        {view === 'bookings' && <><section className="desk-card"><h2>Динамика по дням</h2>
          {data.daily?.some(row => row.slice(1).some(Boolean)) ? <div className="insights-scroll"><table>
            <thead><tr><th>Дата</th><th>Брони</th><th>Гости</th><th>Отмены</th><th>Неявки</th></tr></thead>
            <tbody>{data.daily.map(([date, ...row]) => <tr key={date}><th>{date}</th>{row.map((n, i) =>
              <td key={i}><meter min={0} max={Math.max(1, ...data.daily!.map(day => Number(day[i + 1])))} value={n} /> {n}</td>)}</tr>)}</tbody>
          </table></div> : <p className="desk-empty">Нет данных за выбранный период.</p>}</section>
          <section className="desk-card"><h2>Востребованность времени</h2>
            <select aria-label="Показатель тепловой карты" value={Number(heatGuests)} onChange={e => setHeatGuests(e.target.value === '1')}>
              <option value="0">Бронирования</option><option value="1">Гости</option>
            </select>
            <Heatmap cells={data.heat ?? []} guest={heatGuests} />
            <p>{(data.heat ?? []).slice().sort((a, b) => b[heatGuests ? 3 : 2] - a[heatGuests ? 3 : 2]).slice(0, 3)
              .map(([day, hour, bookings, guests]) => days[day - 1] + ' ' + hour + ':00 · ' + (heatGuests ? guests : bookings)).join(' / ')}</p>
          </section><div className="desk-columns"><Breakdown title="Размер компании" data={data.sizes} />
            <Breakdown title="Статусы" data={data.statuses} /></div></>}
        {view === 'requests' && <section className="desk-card"><h2>Воронка заявок</h2>
          <p>Получено {value(data.received)} → Обработано {value(data.processed)} →
            Создано броней {value(data.linked)} → Гости пришли {value(data.arrived)}</p></section>}
        {view === 'guests' && <Breakdown title="Количество бронирований на гостя" data={data.distribution} />}
      </section>
    })}</div>
  </div>
}

export function DesktopAudit({ request, venue, venues }: { request: BookingCall; venue: Venue; venues: Venue[] }) {
  const [scope, setScope] = useState(venue.id)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [actor, setActor] = useState('')
  const [action, setAction] = useState('')
  const [page, setPage] = useState(0)
  const ready = !start || !end || start <= end
  const data = useInsights<Audit>(request, 'audit', new URLSearchParams({
    venues: scope === 'all' ? venues.map(v => v.id).join(',') : scope, page: String(page),
    ...(start ? { start } : {}), ...(end ? { end } : {}), ...(actor ? { actor } : {}), ...(action ? { action } : {}),
  }), ready)
  const rows = data.result?.data
  return <div className="desk-work"><h1>Журнал действий</h1><p>События за последние 180 дней</p>
    <div className="insights-toolbar">
      <label>Начало<input type="date" value={start} onChange={e => { setStart(e.target.value); setPage(0) }} /></label>
      <label>Конец<input type="date" value={end} onChange={e => { setEnd(e.target.value); setPage(0) }} /></label>
      <label>Сотрудник<select value={actor} onChange={e => { setActor(e.target.value); setPage(0) }}>
        <option value="">Все сотрудники</option>{actor && !rows?.people.some(p => p.id === actor) && <option value={actor}>Выбранный сотрудник</option>}
        {rows?.people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label>Действие<select value={action} onChange={e => { setAction(e.target.value); setPage(0) }}>
        <option value="">Все действия</option>{action && !rows?.actions.includes(action) && <option value={action}>{labels[action] ?? action}</option>}
        {rows?.actions.map(a => <option key={a} value={a}>{labels[a] ?? a}</option>)}</select></label>
      <label>Заведение<select value={scope} onChange={e => { setScope(e.target.value); setPage(0); setActor(''); setAction('') }}>
        {venues.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
        {venues.length > 1 && <option value="all">Оба заведения</option>}</select></label>
    </div>
    {ready ? <InsightsState result={data.result} retry={data.refresh} /> : <p>Начало периода должно предшествовать концу.</p>}
    {rows && <section className="desk-card insights-scroll">{rows.entries.length ? <table>
      <thead><tr>{['Дата и время', 'Сотрудник', 'Заведение', 'Действие', 'Объект', 'Результат', 'Описание']
        .map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.entries.map(e => <tr key={e.key}><td>{new Date(e.at).toLocaleString('ru')}</td>
        <td>{e.display_name || (e.actor ? 'Сотрудник' : '—')}</td><td>{venues.find(v => v.id === e.venue)?.name}</td>
        <td>{eventName(e)}</td><td title={e.object_id}>{kinds[e.kind]} {e.kind !== 'settings' && e.object_id?.slice(0, 8)}</td>
        <td>Успешно</td><td>{e.description ? e.description.split(', ').map(key => settingsLabels[key] ?? key).join(', ') : eventName(e)}</td></tr>)}</tbody>
    </table> : <p className="desk-empty">За этот период событий нет.</p>}</section>}
    <div className="insights-toolbar"><button className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Назад</button>
      <button className="secondary" disabled={!rows?.more} onClick={() => setPage(page + 1)}>Следующая</button></div>
  </div>
}

export function DesktopNotifications({ request, venue, openEntity }: {
  request: BookingCall; venue: Venue; openEntity: (kind: 'booking' | 'request', id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [unread, setUnread] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLDialogElement>(null)
  const query = new URLSearchParams({ venues: venue.id, unread: String(open && unread) })
  const feed = useInsights<Feed>(request, 'notifications', query)
  useEffect(() => { if (open && !ref.current?.open) ref.current?.showModal() }, [open])
  async function read(key?: string) {
    setBusy(true)
    setError('')
    try {
      await request('/desktop/notifications/read?' + new URLSearchParams({ venues: venue.id, ...(key ? { key } : {}) }), 'POST')
      feed.refresh(true)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Не удалось отметить прочитанным.') }
    finally { setBusy(false) }
  }
  const count = feed.result?.data?.unread
  return <><button className="secondary" aria-label={'Уведомления' + (count ? ', непрочитанных: ' + count : '')}
    onClick={() => { setOpen(true); feed.refresh() }}><Bell size={18} />{count ? <span>{count}</span> : null}</button>
    <dialog ref={ref} className="insights-drawer" aria-label="Уведомления" onClose={() => setOpen(false)}>
      <div className="insights-toolbar"><h2>Уведомления · {venue.name}</h2>
        <button className="secondary" onClick={() => ref.current?.close()}>Закрыть</button></div>
      <div className="insights-toolbar">
        <button className="secondary" aria-pressed={unread} onClick={() => setUnread(!unread)}>Только непрочитанные</button>
        <button className="secondary" disabled={!count || busy} onClick={() => void read()}>Прочитать все</button>
      </div>
      <InsightsState result={feed.result} retry={feed.refresh} />{error && <p role="alert">{error}</p>}
      {feed.result?.data?.entries.length === 0 && <p className="desk-empty">Уведомлений нет.</p>}
      {feed.result?.data?.entries.map((event, i, entries) => {
        const date = event.at.slice(0, 10)
        const kind = event.kind === 'intake' ? 'request' : 'booking'
        return <div key={event.key}>
          {(i === 0 || entries[i - 1].at.slice(0, 10) !== date) && <h3>{date}</h3>}
          <section className="desk-card"><h2>{eventName(event)}</h2>
            <p>{event.at.slice(11, 16)}{!event.read && ' · Непрочитано'}</p>
            <div className="insights-toolbar">
              {event.object_id && (event.kind === 'intake' || (event.kind === 'booking' && event.action !== 'deleted')) &&
                <button className="secondary" onClick={() => {
                  ref.current?.close()
                  if (!event.read) void read(event.key)
                  openEntity(kind, event.object_id!)
                }}>Открыть</button>}
              {!event.read && <button className="secondary" disabled={busy} onClick={() => void read(event.key)}>Прочитано</button>}
            </div>
          </section>
        </div>
      })}
    </dialog></>
}

