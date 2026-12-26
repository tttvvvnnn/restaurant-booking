import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, ChartNoAxesCombined, ScrollText, Building2, CalendarDays, ChevronDown, CircleAlert, ClipboardList, FileText, Inbox, LayoutGrid, Lock, Settings,
  LoaderCircle, LogOut, Monitor, PanelLeftClose, PanelLeftOpen, Send, ShieldCheck,
} from 'lucide-react'
import { checkVenueAccess, type VenueList } from './api'
import { protectedBookingCall } from './bookingApi'
import { DesktopWorkspace, type WorkSection } from './DesktopWorkspace'
import { CmsChooser } from './CmsChooser'
import { CmsWorkspace } from './CmsWorkspace'
import { cmsSites } from './cmsApi'
import { FormProtection, useLeaveForm } from './FormProtection'
import { useLiveData } from './useLiveData'
import type { components } from './api-schema'
import './style.css'
import './desktop.css'
import './desktop-insights.css'
import { DesktopAnalytics, DesktopAudit, DesktopNotifications } from './DesktopInsights'

const auth = '/api/v1/auth'
const desktop = auth + '/desktop'
type Session = components['schemas']['SessionView']
type Device = components['schemas']['SessionItem']
type Mode = 'off' | 'enabled' | 'smoke'
type Section = WorkSection | 'sessions' | 'content' | 'analytics' | 'audit'
const navigation = [
  { id: 'overview', name: 'Обзор', icon: LayoutGrid },
  { id: 'calendar', name: 'Календарь', icon: CalendarDays },
  { id: 'bookings', name: 'Брони', icon: ClipboardList },
  { id: 'requests', name: 'Заявки', icon: Inbox },
  { id: 'analytics', name: 'Аналитика', icon: ChartNoAxesCombined, restricted: true },
  { id: 'audit', name: 'Журнал действий', icon: ScrollText, restricted: true },
  { id: 'closures', name: 'Закрытия', icon: Lock, restricted: true },
  { id: 'settings', name: 'Настройки', icon: Settings, restricted: true },
  { id: 'content', name: 'Контент', icon: FileText, restricted: true },
  { id: 'sessions', name: 'Сеансы', icon: Monitor },
] satisfies { id: Section; name: string; icon: typeof Monitor; restricted?: boolean }[]

const messages: Record<string, string> = {
  denied: 'Для этой учётной записи нет доступа. Обратитесь к администратору.',
  invalid: 'Не удалось подтвердить вход через Telegram. Попробуйте ещё раз.',
  unavailable: 'Вход временно недоступен. Попробуйте позже.',
  expired: 'Сеанс завершён. Войдите через Telegram.',
}
const initialResult = new URLSearchParams(location.search).get('login') ?? ''
if (initialResult) history.replaceState(null, '', location.pathname + location.hash)

class RequestError extends Error {
  constructor(public status: number) {
    super('Не удалось выполнить запрос. Попробуйте ещё раз.')
  }
}

async function request<T>(url: string, method = 'GET', csrf?: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: 'no-store',
    signal,
    headers: csrf ? { 'X-Booking-CSRF': csrf } : undefined,
  })
  if (!response.ok) throw new RequestError(response.status)
  return response.status === 204 ? undefined as T : await response.json() as T
}

function Brand() {
  return <div className="brand"><span className="brand-mark"><Building2 size={19} /></span><span>Заведения</span></div>
}

function Login({ mode, pending, message, retry }: {
  mode: Mode; pending: boolean; message: string; retry?: () => void
}) {
  const [leaving, setLeaving] = useState(false)
  const smokeDone = mode === 'smoke' && initialResult === 'smoke' && !message
  return <main className="login">
    <section className="login-card">
      <Brand />
      <h1>Вход в панель</h1>
      <p>Войдите через Telegram с учётной записью сотрудника.</p>
      {message && <div className="notice" role="alert"><CircleAlert size={18} />{message}</div>}
      {smokeDone && <div className="notice success" role="status"><ShieldCheck size={18} />
        Ответ Telegram проверен. Рабочий сеанс не создан.
      </div>}
      {retry ? <button className="primary" onClick={retry}>Повторить проверку</button>
        : <button className="primary" disabled={pending || leaving || mode === 'off'} onClick={() => {
          setLeaving(true)
          location.assign(desktop + '/start')
        }}>
          {pending || leaving ? <LoaderCircle className="spin" size={18} /> : <Send size={17} />}
          {pending ? 'Проверяем сеанс…' : leaving ? 'Открываем Telegram…' : 'Войти через Telegram'}
          {!pending && !leaving && <ArrowRight className="push-right" size={16} />}
        </button>}
      {!pending && mode === 'off' && !retry && <p className="availability">Вход на компьютере пока недоступен.</p>}
    </section>
  </main>
}

function Sessions({ session, end }: {
  session: Session; end: (path: string, method: string, leaves: boolean) => Promise<void>
}) {
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [error, setError] = useState(false)
  const [pending, setPending] = useState(false)
  const [confirmation, setConfirmation] = useState<Device | 'all' | null>(null)
  const load = useCallback(async (signal?: AbortSignal) => {
    setError(false)
    try { setDevices(await request<Device[]>(desktop + '/sessions', 'GET', undefined, signal)) }
    catch { if (!signal?.aborted) setError(true) }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load, session.csrf])
  async function confirm() {
    if (!confirmation || pending) return
    const target = confirmation
    setPending(true)
    try {
      if (target === 'all') await end(auth + '/logout-all', 'POST', true)
      else await end(desktop + '/sessions/' + target.id, 'DELETE', target.current)
      setConfirmation(null)
      if (target !== 'all' && !target.current) await load()
    } finally { setPending(false) }
  }
  return <>
    <div className="page-heading"><div><h1>Активные сеансы</h1><p>Просматривайте и завершайте собственные сеансы на компьютерах.</p></div>
      <button className="secondary" onClick={() => setConfirmation('all')}><LogOut size={16} />Выйти на всех устройствах</button>
    </div>
    <section className="panel device-list" aria-label="Сеансы на компьютерах">
      {error ? <div className="load-state" role="alert">Не удалось загрузить сеансы. <button className="text-button" onClick={() => void load()}>Повторить</button></div>
        : devices === null ? <div className="load-state" role="status"><LoaderCircle className="spin" size={18} />Загрузка сеансов…</div>
          : devices.length === 0 ? <div className="load-state">Активных сеансов нет.</div>
            : devices.map(device => <div className="device" key={device.id}>
              <span className="device-icon"><Monitor size={21} /></span>
              <div><strong>{device.current ? 'Этот компьютер' : 'Сеанс на компьютере'}</strong>
                <small>Последняя активность: {formatDate(device.last_interaction_at)}</small>
              </div>
              <button className="secondary" onClick={() => setConfirmation(device)}>Завершить</button>
            </div>)}
    </section>
    {confirmation && <Confirm
      title={confirmation === 'all' ? 'Выйти на всех устройствах?' : 'Завершить сеанс?'}
      detail={confirmation === 'all' ? 'Понадобится снова войти на компьютерах и в Telegram.' : 'Для доступа из этого сеанса понадобится снова войти через Telegram.'}
      busy={pending} cancel={() => setConfirmation(null)} confirm={() => void confirm()}
    />}
  </>
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function Confirm({ title, detail, busy, cancel, confirm }: {
  title: string; detail: string; busy: boolean; cancel: () => void; confirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="confirm" onCancel={event => {
    event.preventDefault()
    if (!busy) cancel()
  }} aria-labelledby="confirm-title">
    <h2 id="confirm-title">{title}</h2><p>{detail}</p>
    <div className="dialog-actions">
      <button className="secondary" onClick={cancel} disabled={busy}>Отмена</button>
      <button className="primary" onClick={confirm} disabled={busy}>{busy ? 'Выполняется…' : 'Подтвердить'}</button>
    </div>
  </dialog>
}

function Dashboard({ session, expired, signedOut, updateSession }: {
  session: Session; expired: () => void; signedOut: () => void; updateSession: (data: Session) => void
}) {
  const [requestedSection, setSection] = useState<Section>('overview')
  const [accessible, setAccessible] = useState<VenueList>()
  const [venueId, setVenueId] = useState('')
  const [entity, setEntity] = useState<{ kind: 'booking' | 'request'; id: string }>()
  const [siteId, setSiteId] = useState('')
  const [venueError, setVenueError] = useState(false)
  const [viewRevision, resetWorkspace] = useState(0)
  const leave = useLeaveForm()
  const admin = session.role === 'admin'
  const section = !admin && (requestedSection === 'settings' || requestedSection === 'closures' || requestedSection === 'content' || requestedSection === 'analytics' || requestedSection === 'audit')
    ? 'overview' : requestedSection
  const venue = accessible?.venues.find(item => item.id === venueId) ?? accessible?.venues[0]
  const scope = useMemo(() => new AbortController(), [session.csrf])
  useEffect(() => () => scope.abort(), [scope])
  const bookingCall = useMemo(() => protectedBookingCall(scope.signal, code => {
    if (code === 401) expired()
  }, session.csrf), [scope, session.csrf, expired])
  const content = section === 'content'
  const sites = useLiveData(content ? 'sites' : undefined,
    useCallback(signal => cmsSites(bookingCall, signal), [bookingCall]))
  const venueSites = sites.result?.data
  const siteList = venueSites?.some(item => item.id === 'beer-bar') && venueSites.some(item => item.id === 'restaurant')
    ? [...venueSites, { id: 'chooser', name: 'Страница выбора заведений', timezone: 'UTC' }] : venueSites
  const site = siteList?.find(item => item.id === siteId) ?? siteList?.find(item => item.id === venue?.id) ?? siteList?.[0]
  const selection = content ? site : venue
  const selectionLabel = content ? 'Сайт' : 'Заведение'

  const fetchVenues = useCallback(async (signal: AbortSignal) => {
    setVenueError(false)
    try {
      const result = await checkVenueAccess(signal)
      if (signal.aborted) return
      if (result.access === 'active') setAccessible(result.data)
      else expired()
    } catch { if (!signal.aborted) setVenueError(true) }
  }, [expired])
  useEffect(() => { void fetchVenues(scope.signal) }, [fetchVenues, scope])
  const [collapsed, setCollapsed] = useState(false)
  const [message, setMessage] = useState('')
  const [logoutAll, setLogoutAll] = useState(false)
  const [ending, setEnding] = useState(false)
  const menu = useRef<HTMLDetailsElement>(null)
  const role = session.role === 'admin' ? 'Администратор' : 'Официант'
  const name = session.display_name || 'Сотрудник'

  useEffect(() => {
    let last = 0
    const controller = new AbortController()
    const check = () => {
      if (document.visibilityState === 'visible') {
        void request<Session>(desktop + '/session', 'GET', undefined, controller.signal).then(updateSession).catch(error => {
          if (error instanceof RequestError && (error.status === 401 || error.status === 403)) expired()
        })
      }
    }
    const activity = (event: Event) => {
      const now = Date.now()
      if (!event.isTrusted || now - last < 60_000 || document.visibilityState !== 'visible') return
      last = now
      void request(desktop + '/activity', 'POST', session.csrf, controller.signal).catch(error => {
        if (error instanceof RequestError && (error.status === 401 || error.status === 403)) expired()
      })
    }
    const timer = window.setInterval(check, 60_000)
    document.addEventListener('visibilitychange', check)
    document.addEventListener('pointerdown', activity)
    document.addEventListener('keydown', activity)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      document.removeEventListener('pointerdown', activity)
      document.removeEventListener('keydown', activity)
    }
  }, [expired, session.csrf, updateSession])

  async function end(path: string, method: string, leaves: boolean) {
    setMessage('')
    try {
      await request(path, method, session.csrf)
      if (leaves) signedOut()
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) expired()
      else setMessage('Не удалось завершить сеанс. Попробуйте ещё раз.')
    }
  }

  function navigate(next: Section) {
    if (menu.current) menu.current.open = false
    if (next !== section) leave(() => {
      setEntity(undefined)
      setSection(next)
      resetWorkspace(value => value + 1)
      setMessage('')
    })
  }

  return <div className={'shell' + (collapsed ? ' collapsed' : '')}>
    <aside className="sidebar">
      <Brand />
      <nav aria-label="Панель управления">
        {navigation.filter(item => !('restricted' in item) || admin).map(({ id, name, icon: Icon }) =>
          <button key={id} aria-current={section === id ? 'page' : undefined} onClick={() => navigate(id)}
            title={name}><Icon size={19} /><span>{name}</span></button>)}
      </nav>
      <button className="collapse-sidebar" aria-label={collapsed ? 'Развернуть панель' : 'Свернуть панель'}
        aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
        {collapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}<span>Свернуть</span>
      </button>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <label className="desk-venue"><span>{selectionLabel}</span>
          <select aria-label={selectionLabel} value={selection?.id ?? ''} disabled={!selection} onChange={event => {
            const id = event.target.value
            leave(() => { (content ? setSiteId : setVenueId)(id); setEntity(undefined); setMessage('') })
          }}>
            {!selection && <option value="">{(content ? sites.result?.error : venueError)
              ? 'Недоступно' : content ? 'Выберите сайт' : 'Выберите заведение'}</option>}
            {(content ? siteList : accessible?.venues)?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        {venue && <DesktopNotifications key={venue.id} request={bookingCall} venue={venue}
          openEntity={(kind, id) => leave(() => {
            setEntity({ kind, id })
            setSection(kind === 'booking' ? 'bookings' : 'requests')
            resetWorkspace(value => value + 1)
          })} />}
        <details className="user" ref={menu}>
          <summary><span className="avatar">{name.trim().slice(0, 1).toUpperCase() || 'С'}</span>
            <span className="identity"><strong>{name}</strong><small>{role}</small></span><ChevronDown size={16} />
          </summary>
          <div className="user-menu">
            <button onClick={() => navigate('sessions')}><Monitor size={17} />Активные сеансы</button>
            <button disabled={ending} onClick={() => {
              leave(() => {
                setEnding(true)
                void end(desktop + '/logout', 'POST', true).finally(() => setEnding(false))
              })
            }}><LogOut size={17} />Выйти</button>
            <button onClick={() => {
              if (menu.current) menu.current.open = false
              leave(() => setLogoutAll(true))
            }}><LogOut size={17} />Выйти на всех устройствах</button>
          </div>
        </details>
      </header>
      <main className="content">
        {message && <div className="notice" role="alert"><CircleAlert size={18} />{message}</div>}
        {section === 'content' ? site?.id === 'chooser' ? <CmsChooser request={bookingCall} /> : site ? <CmsWorkspace key={site.id} site={site} request={bookingCall} />
          : sites.result?.error ? <div className="desk-error" role="alert">Не удалось загрузить сайты.
            <button className="secondary" onClick={() => sites.refresh()}>Повторить</button></div>
            : <p role="status">{siteList ? 'Доступных сайтов нет.' : 'Загружаем сайты…'}</p>
        : section === 'sessions' ? <Sessions session={session} end={end} /> : accessible && venue
          ? section === 'analytics' ? <DesktopAnalytics key={venue.id} request={bookingCall} venue={venue} venues={accessible.venues} />
            : section === 'audit' ? <DesktopAudit key={venue.id} request={bookingCall} venue={venue} venues={accessible.venues} />
            : <DesktopWorkspace key={venue.id + ':' + viewRevision} venue={venue} venues={accessible.venues}
            admin={admin} section={section} entity={entity} selectSection={setSection} request={bookingCall} version={accessible.version ?? undefined} />
          : venueError ? <div className="desk-error" role="alert">Не удалось загрузить заведения. <button
            className="secondary" onClick={() => void fetchVenues(scope.signal)}>Повторить</button></div>
            : <p role="status">{accessible ? 'Доступных заведений нет.' : 'Загружаем заведения…'}</p>}
      </main>
    </div>
    {logoutAll && <Confirm title="Выйти на всех устройствах?"
      detail="Понадобится снова войти на компьютерах и в Telegram."
      busy={ending} cancel={() => setLogoutAll(false)} confirm={() => {
        setEnding(true)
        void end(auth + '/logout-all', 'POST', true).finally(() => {
          setEnding(false)
          setLogoutAll(false)
        })
      }} />}
  </div>
}

function DesktopApp() {
  const [session, setSession] = useState<Session | null>(null)
  const [mode, setMode] = useState<Mode>('off')
  const [pending, setPending] = useState(true)
  const [fault, setFault] = useState(false)
  const [message, setMessage] = useState(Object.hasOwn(messages, initialResult) ? messages[initialResult] : '')
  const restore = useCallback(async (signal?: AbortSignal) => {
    setPending(true)
    setFault(false)
    try {
      const configuration = await request<{ mode: Mode }>(desktop + '/status', 'GET', undefined, signal)
      setMode(configuration.mode)
      if (configuration.mode === 'enabled') {
        setSession(await request<Session>(desktop + '/session', 'GET', undefined, signal))
      }
    } catch (error) {
      if (signal?.aborted) return
      if (error instanceof RequestError && error.status === 403) setMessage(messages.denied)
      else if (!(error instanceof RequestError && error.status === 401)) {
        setMessage('Не удалось проверить сеанс. Попробуйте ещё раз.')
        setFault(true)
      }
    } finally { if (!signal?.aborted) setPending(false) }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void restore(controller.signal)
    return () => controller.abort()
  }, [restore])
  const expired = useCallback(() => { setSession(null); setMessage(messages.expired) }, [])
  const signedOut = useCallback(() => { setSession(null); setMessage('') }, [])
  return session
    ? <FormProtection><Dashboard session={session} expired={expired} signedOut={signedOut} updateSession={setSession} /></FormProtection>
    : <Login mode={mode} pending={pending} message={message} retry={fault ? () => {
      setMessage('')
      void restore()
    } : undefined} />
}

createRoot(document.getElementById('root')!).render(<DesktopApp />)
