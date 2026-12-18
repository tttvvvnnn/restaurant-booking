import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Phone, RefreshCw } from 'lucide-react'
import { dialTarget, displayPhone } from './bookingActions'
import type { WebsiteRequestDetail, venueApi } from './bookingApi'
import { bookingDateLabel } from './bookingDates'
import { Button } from './components/ui/button'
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

function RequestDetails({ api, id }: { api: Api; id: string }) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ attempt: number; entry?: WebsiteRequestDetail }>()
  const current = result?.attempt === attempt ? result : undefined
  useEffect(() => {
    const controller = new AbortController()
    void api.websiteRequest(id, controller.signal).then(
      entry => { if (!controller.signal.aborted) setResult({ attempt, entry }) },
      () => { if (!controller.signal.aborted) setResult({ attempt }) },
    )
    return () => controller.abort()
  }, [api, id, attempt])

  if (!current) return <p role="status">Загружаем заявку…</p>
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
      <a href={href} className="dial-link"><Phone size={17} aria-hidden="true" />Позвонить</a>
    </Button>}
    <small className="muted">Это заявка с сайта, а не подтверждённая бронь.</small>
  </section>
}

export function WebsiteRequests({ api, venueId, venueName, onBack }: {
  api: Api; venueId: string; venueName: string; onBack: () => void
}) {
  const [selected, setSelected] = useState<string>()
  const [offset, setOffset] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const load = useCallback((signal: AbortSignal) =>
    api.websiteRequests(pageSize, offset, signal), [api, offset])
  const queue = useLiveData(selected ? undefined : `${venueId}:${offset}`, load)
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
    {selected ? <RequestDetails key={selected} api={api} id={selected} /> : <>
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
          </section> : <ul className="stack" aria-label="Заявки с сайта">
            {entries.map(entry => <li key={entry.id}>
              <Button className="w-full justify-between text-left" onClick={() => setSelected(entry.id)}>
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
