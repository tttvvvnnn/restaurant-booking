import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { loadVenues, type Venue, type VenueList } from './api'
import { Bookings, VenuePicker } from './Bookings'
import './style.css'

declare global {
  interface Window {
    Telegram?: { WebApp?: {
      initData: string; initDataUnsafe?: { start_param?: string }; ready: () => void
    } }
  }
}

function App() {
  const [data, setData] = useState<VenueList>()
  const [venue, setVenue] = useState<Venue>()
  const [bookingId, setBookingId] = useState<string>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const telegram = window.Telegram?.WebApp
    telegram?.ready()
    let active = true
    loadVenues(telegram?.initData ?? '').then(
      (result) => {
        if (!active) return
        setData(result)
        const start = telegram?.initDataUnsafe?.start_param ??
          new URLSearchParams(location.search).get('tgWebAppStartParam') ?? ''
        const match = /^(restaurant|beer-bar)_([0-9a-f-]{36})$/i.exec(start)
        if (match) {
          setVenue(result.venues.find((item) => item.id === match[1]))
          setBookingId(match[2])
        }
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Не удалось загрузить данные.')
      },
    )
    return () => { active = false }
  }, [attempt])

  return (
    <main>
      {!venue && <header>
        <span>Бронирования</span>
        {data && <small>{data.role === 'admin' ? 'Администратор' : 'Официант'}</small>}
      </header>}
      {venue && data ? (
        <Bookings key={venue.id} venue={venue} venues={data.venues}
          admin={data.role === 'admin'} initialId={bookingId} onPick={setVenue}
          onBack={() => { setVenue(undefined); setBookingId(undefined) }} />
      ) : error ? (
            <div role="alert">
              <p>{error}</p>
              <button onClick={() => { setError(''); setAttempt(attempt + 1) }}>Повторить</button>
            </div>
      ) : !data ? <p role="status">Загружаем заведения…</p> :
        <VenuePicker venues={data.venues} onPick={setVenue} />}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
