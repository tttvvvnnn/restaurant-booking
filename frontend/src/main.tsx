import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { Clock, LockKeyhole, RefreshCw } from 'lucide-react'
import { MotionConfig } from 'motion/react'
import { checkVenueAccess, loadVenues, type Venue, type VenueList } from './api'
import { Bookings, VenuePicker } from './Bookings'
import { protectedBookingCall, type BookingCall } from './bookingApi'
import { describeApiError } from './apiErrors'
import { Button } from './components/ui/button'
import { websiteRequestLink } from './websiteRequestLink'
import './style.css'

declare global {
  interface Window {
    Telegram?: { WebApp?: {
      initData: string; initDataUnsafe?: { start_param?: string }; ready: () => void
      platform?: string; openLink?: (url: string) => void; setHeaderColor?: (color: string) => void
      setBackgroundColor?: (color: string) => void; setBottomBarColor?: (color: string) => void
      isVersionAtLeast?: (version: string) => boolean
      enableClosingConfirmation?: () => void
      disableClosingConfirmation?: () => void
      close?: () => void
    } }
  }
}

type BlockedAccess = 'expired' | 'revoked' | 'checking' | 'unverified'
const accessCopy = {
  expired: [Clock, 'Сеанс истёк', 'Откройте приложение заново из Telegram-бота.'],
  revoked: [LockKeyhole, 'Доступ ограничен', 'У вас больше нет доступа к бронированиям. Обратитесь к администратору.'],
  checking: [RefreshCw, 'Проверяем доступ…', ''],
  unverified: [RefreshCw, 'Не удалось проверить доступ', 'Проверьте подключение и повторите попытку.'],
} as const

function AccessScreen({ access, retry }: { access: BlockedAccess; retry: () => void }) {
  const [outside, setOutside] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { heading.current?.focus() }, [access])
  const [Icon, title, copy] = accessCopy[access]

  function close() {
    const telegram = window.Telegram?.WebApp
    if (telegram?.initData && telegram.close) {
      try { telegram.close(); return }
      catch { /* An unsupported WebView can still show the reopening instruction. */ }
    }
    setOutside(true)
  }

  return <section className="panel stack access-panel" aria-labelledby="access-heading">
    <div className="access-symbol"><Icon aria-hidden="true" size={26} /></div>
    <h1 id="access-heading" ref={heading} tabIndex={-1}>{title}</h1>
    {copy && <p>{copy}</p>}
    {access === 'unverified' && <Button variant="primary" onClick={retry}>Повторить проверку</Button>}
    {access !== 'checking' && <Button variant={access === 'unverified' ? 'outline' : 'primary'}
      onClick={close}>Закрыть приложение</Button>}
    {outside && <p role="status">Закройте эту вкладку и откройте приложение из Telegram-бота.</p>}
  </section>
}

function App() {
  const [data, setData] = useState<VenueList>()
  const [venue, setVenue] = useState<Venue>()
  const [bookingId, setBookingId] = useState<string>()
  const [initialDay, setInitialDay] = useState<string>()
  const [websiteRequestId, setWebsiteRequestId] = useState<string>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [request, setRequest] = useState<BookingCall>()
  const [access, setAccess] = useState<BlockedAccess>()
  const [accessNotice, setAccessNotice] = useState('')
  const session = useRef<AbortController>(null)
  const verification = useRef<AbortController>(null)

  function endAccess(next: BlockedAccess) {
    session.current?.abort()
    session.current = null
    setRequest(undefined)
    setData(undefined)
    setBookingId(undefined)
    setInitialDay(undefined)
    setWebsiteRequestId(undefined)
    setAccess(next)
    setAccessNotice('')
    if (next === 'expired' || next === 'revoked') setVenue(undefined)
  }

  function activate(result: VenueList) {
    const controller = new AbortController()
    session.current = controller
    const call = protectedBookingCall(controller.signal, (status) => {
      if (session.current !== controller) return
      const next = status === 401 ? 'expired' : 'checking'
      flushSync(() => endAccess(next))
      if (next === 'checking') void verifyAccess()
    })
    setData(result)
    setRequest(() => call)
    setAccess(undefined)
  }

  async function verifyAccess() {
    if (verification.current) return
    setAccess('checking')
    const controller = new AbortController()
    verification.current = controller
    try {
      const result = await checkVenueAccess(controller.signal)
      if (controller.signal.aborted) return
      if (result.access === 'active') {
        activate(result.data)
        setVenue(current => result.data.venues.find(item => item.id === current?.id))
        setAccessNotice(describeApiError(403, undefined).message)
      } else endAccess(result.access)
    } catch {
      if (!controller.signal.aborted) setAccess('unverified')
    } finally {
      if (verification.current === controller) verification.current = null
    }
  }

  useEffect(() => {
    const telegram = window.Telegram?.WebApp
    if (telegram?.isVersionAtLeast?.('6.9')) {
      telegram.setHeaderColor?.('#f6f4ed')
      telegram.setBackgroundColor?.('#f6f4ed')
    }
    if (telegram?.isVersionAtLeast?.('7.10')) telegram.setBottomBarColor?.('#f6f4ed')
    telegram?.ready()
    let active = true
    loadVenues(telegram?.initData ?? '').then(
      (result) => {
        if (!active) return
        activate(result)
        const start = telegram?.initDataUnsafe?.start_param ??
          new URLSearchParams(location.search).get('tgWebAppStartParam') ?? ''
        const match = /^(restaurant|beer-bar)_([0-9a-f-]{36})$/i.exec(start)
        const dayLink = /^(restaurant|beer-bar)_day_(\d{4}-\d{2}-\d{2})$/.exec(start)
        const requestLink = websiteRequestLink(start)
        if (requestLink) {
          const linkedVenue = result.venues.find(item => item.id === requestLink.venueId)
          if (linkedVenue) {
            setVenue(linkedVenue)
            setWebsiteRequestId(requestLink.requestId)
          }
        } else if (match) {
          setVenue(result.venues.find((item) => item.id === match[1]))
          setBookingId(match[2])
        } else if (dayLink) {
          const date = new Date(`${dayLink[2]}T00:00:00Z`)
          if (dayLink[2] >= '0001-01-01' && Number.isFinite(date.getTime()) &&
              date.toISOString().slice(0, 10) === dayLink[2]) {
            setVenue(result.venues.find((item) => item.id === dayLink[1]))
            setInitialDay(dayLink[2])
          }
        }
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Не удалось загрузить данные.')
      },
    )
    return () => {
      active = false
      session.current?.abort()
      session.current = null
      verification.current?.abort()
      verification.current = null
    }
  }, [attempt])

  if (access) return <main className="access-screen"><AccessScreen access={access} retry={verifyAccess} /></main>

  return (
    <main>
      {!data && <header>
        <span>Бронирования</span>
      </header>}
      {venue && data && request ? (
        <Bookings key={venue.id} venue={venue} venues={data.venues}
          request={request} accessNotice={accessNotice}
          admin={data.role === 'admin'} initialId={bookingId} initialDay={initialDay} version={data.version ?? undefined}
          initialWebsiteRequestId={websiteRequestId}
          onBack={() => {
            setVenue(undefined); setBookingId(undefined); setInitialDay(undefined)
            setWebsiteRequestId(undefined); setAccessNotice('')
          }} />
      ) : error ? (
            <div role="alert">
              <p>{error}</p>
              <Button onClick={() => { setError(''); setAttempt(attempt + 1) }}>Повторить</Button>
            </div>
      ) : !data || !request ? <p role="status">Загружаем заведения…</p> :
        <><VenuePicker venues={data.venues} request={request} onPick={setVenue} />
          {accessNotice && <p className="panel access-notice" role="status">{accessNotice}</p>}</>}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<MotionConfig reducedMotion="user"><App /></MotionConfig>)
