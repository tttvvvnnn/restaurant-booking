import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, Building2, ChevronDown, CircleAlert, Clock3, LayoutGrid,
  LoaderCircle, LogOut, Monitor, PanelLeftClose, PanelLeftOpen, Send, ShieldCheck,
} from 'lucide-react'
import { checkVenueAccess } from './api'
import type { components } from './api-schema'
import './desktop.css'

const auth = '/api/v1/auth'
const desktop = auth + '/desktop'
type Session = components['schemas']['SessionView']
type Device = components['schemas']['SessionItem']
type Mode = 'off' | 'enabled' | 'smoke'
type Section = 'overview' | 'sessions'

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

function Overview({ role, expired, openSessions }: {
  role: string; expired: () => void; openSessions: () => void
}) {
  const [venues, setVenues] = useState('')
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void checkVenueAccess(controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (result.access !== 'active') {
        expired()
        return
      }
      const names = result.data.venues.map(venue => venue.name)
      setVenues(new Intl.ListFormat('ru', { type: 'conjunction' }).format(names))
    }).catch(() => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [expired])

  return <>
    <div className="page-heading"><div><h1>Обзор</h1><p>Управление доступом к панели заведений.</p></div></div>
    <section className="panel overview-card">
      <span className="device-icon"><ShieldCheck size={22} /></span>
      <div><h2>Вы вошли в систему</h2><p aria-live="polite">
        {role}{venues && ' · ' + venues}{error && ' · Не удалось загрузить заведения'}
      </p></div>
      <button className="secondary" onClick={openSessions}><Monitor size={16} />Активные сеансы</button>
    </section>
    <p className="session-note"><Clock3 size={15} />Сеанс завершается после часа бездействия.</p>
  </>
}

function Dashboard({ session, expired, signedOut, updateSession }: {
  session: Session; expired: () => void; signedOut: () => void; updateSession: (data: Session) => void
}) {
  const [section, setSection] = useState<Section>('overview')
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
    setSection(next)
    setMessage('')
    if (menu.current) menu.current.open = false
  }

  return <div className={'shell' + (collapsed ? ' collapsed' : '')}>
    <aside className="sidebar">
      <Brand />
      <nav aria-label="Панель управления">
        <button aria-current={section === 'overview' ? 'page' : undefined} onClick={() => navigate('overview')}
          title="Обзор"><LayoutGrid size={19} /><span>Обзор</span></button>
        <button aria-current={section === 'sessions' ? 'page' : undefined} onClick={() => navigate('sessions')}
          title="Сеансы"><Monitor size={19} /><span>Сеансы</span></button>
      </nav>
      <button className="collapse" aria-label={collapsed ? 'Развернуть панель' : 'Свернуть панель'}
        aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
        {collapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}<span>Свернуть</span>
      </button>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <span className="crumb">Управление заведениями</span>
        <details className="user" ref={menu}>
          <summary><span className="avatar">{name.trim().slice(0, 1).toUpperCase() || 'С'}</span>
            <span className="identity"><strong>{name}</strong><small>{role}</small></span><ChevronDown size={16} />
          </summary>
          <div className="user-menu">
            <button onClick={() => navigate('sessions')}><Monitor size={17} />Активные сеансы</button>
            <button disabled={ending} onClick={() => {
              setEnding(true)
              void end(desktop + '/logout', 'POST', true).finally(() => setEnding(false))
            }}><LogOut size={17} />Выйти</button>
            <button onClick={() => {
              if (menu.current) menu.current.open = false
              setLogoutAll(true)
            }}><LogOut size={17} />Выйти на всех устройствах</button>
          </div>
        </details>
      </header>
      <main className="content">
        {message && <div className="notice" role="alert"><CircleAlert size={18} />{message}</div>}
        {section === 'sessions' ? <Sessions session={session} end={end} /> :
          <Overview role={role} expired={expired} openSessions={() => navigate('sessions')} />}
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
    ? <Dashboard session={session} expired={expired} signedOut={signedOut} updateSession={setSession} />
    : <Login mode={mode} pending={pending} message={message} retry={fault ? () => {
      setMessage('')
      void restore()
    } : undefined} />
}

createRoot(document.getElementById('root')!).render(<DesktopApp />)
