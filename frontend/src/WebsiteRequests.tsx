import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Phone, RefreshCw } from 'lucide-react'
import { dialTarget, displayPhone } from './bookingActions'
import { BookingApiError, type Booking, type WebsiteRequestDetail, type venueApi } from './bookingApi'
import { bookingDateLabel } from './bookingDates'
import { Button } from './components/ui/button'
import { Sheet, SheetTitle } from './components/ui/sheet'
import { useLiveData } from './useLiveData'

type Api = ReturnType<typeof venueApi>
const pageSize = 50
const maxOffset = 10_000

function RequestLoadError({ title, retry }: { title: string; retry: () => void }) {
  return <section className="panel stack load-error" role="alert">
    <h2>{title}</h2>
    <p>Проверьте соединение и попробуйте снова.</p>
    <Button variant="outline" onClick={retry}>Повторить загрузку</Button>
  </section>
}

function confirmationError(reason: unknown) {
  if (reason instanceof BookingApiError) {
    if (reason.status === 422 || reason.fields.time) {
      return 'Время заявки недоступно. Согласуйте другое время с гостем.'
    }
    if (reason.status === 409) return 'Бронь по этой заявке недоступна. Обновите список заявок.'
    if (reason.status === 404) return 'Заявка не найдена. Вернитесь к списку и обновите его.'
    return reason.message
  }
  return 'Не удалось подтвердить бронь. Попробуйте ещё раз.'
}

function RequestDetails({ api, id, onConfirmed }: {
  api: Api; id: string; onConfirmed: (booking: Booking) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [confirmError, setConfirmError] = useState('')
  const submission = useRef<AbortController>(null)
  useEffect(() => () => submission.current?.abort(), [])
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ attempt: number; entry?: WebsiteRequestDetail; missing?: boolean }>()
  const current = result?.attempt === attempt ? result : undefined
  useEffect(() => {
    const controller = new AbortController()
    void api.websiteRequest(id, controller.signal).then(
      entry => { if (!controller.signal.aborted) setResult({ attempt, entry }) },
      (reason: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ attempt, missing: reason instanceof BookingApiError && reason.status === 404 })
        }
      },
    )
    return () => controller.abort()
  }, [api, id, attempt])

  async function confirm() {
    if (submission.current) return
    const controller = new AbortController()
    submission.current = controller
    setPending(true)
    setConfirmError('')
    try {
      const booking = await api.confirmWebsiteRequest(id, controller.signal)
      if (!controller.signal.aborted) onConfirmed(booking)
    } catch (reason) {
      if (!controller.signal.aborted) setConfirmError(confirmationError(reason))
    } finally {
      submission.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }

  function cancel() {
    if (submission.current) return
    setConfirming(false)
    setConfirmError('')
  }

  if (!current) return <p role="status">Загружаем заявку…</p>
  if (current.missing) return <section className="panel stack" role="status">
    <h2>Заявка недоступна</h2>
    <p>Возможно, её уже обработали. Нажмите «Назад», чтобы открыть список заявок.</p>
  </section>
  if (!current.entry) return <RequestLoadError title="Не удалось загрузить заявку"
    retry={() => setAttempt(value => value + 1)} />
  const entry = current.entry
  const href = dialTarget(entry.phone)
  return <section className="panel stack">
    <h2 className="[overflow-wrap:anywhere]">{entry.name}</h2>
    <p>{bookingDateLabel(entry.date, true)} · {entry.time.slice(0, 5)} · Гостей: {entry.count}</p>
    <p>{displayPhone(entry.phone)}</p>
    {entry.comment && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.comment}</p>}
    {href && <Button asChild variant="primary">
      <a href={href} className="dial-link flex!"><Phone size={17} aria-hidden="true" />Позвонить</a>
    </Button>}
    <small className="muted">Это заявка с сайта, а не подтверждённая бронь.</small>
    <Button variant="outline" onClick={() => setConfirming(true)}>Подтвердить после звонка</Button>
    {confirming && <Sheet className="stack" onClose={cancel}>
      <SheetTitle>Подтвердить бронь?</SheetTitle>
      <p>Подтвердите только если вы созвонились с гостем и согласовали дату и время.</p>
      {confirmError && <p className="error" role="alert">{confirmError}</p>}
      <Button variant="outline" onClick={cancel} disabled={pending}>Отмена</Button>
      <Button variant="primary" disabled={pending} onClick={() => { void confirm() }}>
        {pending ? 'Подтверждаем…' : confirmError ? 'Повторить подтверждение' : 'Да, подтвердить бронь'}
      </Button>
    </Sheet>}
  </section>
}

export function WebsiteRequests({ api, venueId, venueName, initialRequestId, onBack, onCalendar }: {
  api: Api; venueId: string; venueName: string; initialRequestId?: string
  onBack: () => void; onCalendar: (date: string) => void
}) {
  const [confirmed, setConfirmed] = useState<Booking>()
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState(initialRequestId)
  const [offset, setOffset] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const load = useCallback((signal: AbortSignal) =>
    api.websiteRequests(pageSize, offset, signal), [api, offset])
  const queue = useLiveData(selected ? undefined : `${venueId}:${offset}:${revision}`, load)
  const entries = queue.result?.data

  useLayoutEffect(() => { heading.current?.focus() }, [selected])

  return <>
    <header className="screen-header">
      <Button className="icon-button" aria-label="Назад" onClick={() => {
        if (selected) setSelected(undefined)
        else onBack()
      }}><ChevronLeft aria-hidden="true" /></Button>
      <h1 ref={heading} tabIndex={-1}>{selected ? 'Заявка' : 'Заявки'}</h1>
      {!selected && <Button className="icon-button" aria-label="Обновить"
        onClick={() => queue.refresh()}><RefreshCw aria-hidden="true" /></Button>}
    </header>
    <p className="muted [overflow-wrap:anywhere]">{venueName}</p>
    {selected ? <RequestDetails key={selected} api={api} id={selected} onConfirmed={(booking) => {
      setConfirmed(booking)
      setSelected(undefined)
      setOffset(0)
      setRevision(value => value + 1)
    }} /> : <>
      {confirmed && <section className="panel stack">
        <p role="status">{confirmed.status === 'confirmed' ? 'Бронь подтверждена' : 'Заявка уже обработана'}:
          {' '}{bookingDateLabel(confirmed.date, true)} · {confirmed.time.slice(0, 5)}</p>
        <Button variant="outline" onClick={() => onCalendar(confirmed.date)}>
          Открыть календарь на дату брони
        </Button>
      </section>}
      {!queue.result ? <p role="status">Загружаем заявки…</p>
        : entries === undefined ? <RequestLoadError title="Не удалось загрузить заявки"
          retry={() => queue.refresh()} />
        : <>
          {queue.result.error && <div className="panel refresh-warning" role="alert">
            <p>Не удалось обновить заявки. Показаны последние загруженные данные.</p>
            <Button variant="outline" onClick={() => queue.refresh()}>Повторить обновление</Button>
          </div>}
          {entries.length === 0 ? <section className="panel stack">
            <h2>{offset ? 'На этой странице заявок нет' : 'Новых заявок нет'}</h2>
          </section> : <ul className="stack list-none p-0" aria-label="Заявки с сайта" role="list">
            {entries.map(entry => <li key={entry.id}>
              <Button className="w-full justify-between text-left" onClick={() => {
                setConfirmed(undefined)
                setSelected(entry.id)
              }}>
                <span>{bookingDateLabel(entry.date, true)} · {entry.time.slice(0, 5)} · Гостей: {entry.count}</span>
                <ChevronRight className="shrink-0" size={18} aria-hidden="true" />
              </Button>
            </li>)}
          </ul>}
        </>}
      {(offset > 0 || entries?.length === pageSize && offset < maxOffset) &&
        <div className="flex flex-wrap gap-2" aria-label="Страницы заявок">
          {offset > 0 && <Button variant="outline" onClick={() => setOffset(value => value - pageSize)}>
            Предыдущие</Button>}
          {entries?.length === pageSize && offset < maxOffset &&
            <Button variant="outline" onClick={() => setOffset(value => value + pageSize)}>Следующие</Button>}
        </div>}
    </>}
  </>
}
