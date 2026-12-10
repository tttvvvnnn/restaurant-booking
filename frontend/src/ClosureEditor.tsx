import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { Closure, ClosureConflict, ClosureFields, History, venueApi } from './bookingApi'
import { Button } from './components/ui/button'
import { Disclosure } from './components/ui/disclosure'
import { Input, Textarea } from './components/ui/fields'
import { useProtectForm } from './FormProtection'
import { bookingHistoryDate } from './bookingDates'
import { useFieldFeedback } from './fieldFeedback'

const actionLabels: Record<string, string> = {
  created: 'Бронирование закрыто', updated: 'Период изменён', reopened: 'Бронирование открыто',
}
const describeError = (reason: unknown) => reason instanceof Error ? reason.message : 'Не удалось сохранить.'

export function offsetDay(day: string, offset: number) {
  const date = new Date(day + 'T12:00:00Z')
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

export function formatClosure(item: Closure, day: string) {
  const starts = item.starts_at.slice(0, 10)
  const ends = item.ends_at.slice(0, 10)
  const from = starts < day ? '00:00' : item.starts_at.slice(11, 16)
  const to = ends > day ? '24:00' : item.ends_at.slice(11, 16)
  if (from === '00:00' && to === '24:00') return 'Весь день'
  if (starts === day && ends === offsetDay(day, 1) && item.ends_at.slice(11, 16) !== '00:00') {
    return `${from}–${item.ends_at.slice(11, 16)} следующего дня`
  }
  return `${from}–${to}`
}

function displayBoundary(day: string, time: string, allDay: boolean) {
  if (!day) return 'Выберите дату'
  const label = new Date(day + 'T12:00:00Z').toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'short', timeZone: 'UTC',
  })
  return allDay ? label : `${label} · ${time || '—'}`
}

export function ClosureEditor({ api, day, initial, done, onReopened }: {
  api: ReturnType<typeof venueApi>; day: string; initial?: Closure
  done: () => void; onReopened: () => void
}) {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [comment, setComment] = useState(initial?.comment ?? '')
  const [allDay, setAllDay] = useState(initial?.all_day ?? false)
  const [startDate, setStartDate] = useState(initial?.starts_at.slice(0, 10) ?? day)
  const [startTime, setStartTime] = useState(initial?.starts_at.slice(11, 16) ?? '18:00')
  const [endDate, setEndDate] = useState(initial?.all_day
    ? offsetDay(initial.ends_at.slice(0, 10), -1) : initial?.ends_at.slice(0, 10) ?? offsetDay(day, 1))
  const [endTime, setEndTime] = useState(initial?.ends_at.slice(11, 16) ?? '01:00')
  const [preview, setPreview] = useState<ClosureConflict[]>()
  const [history, setHistory] = useState<History[]>([])
  const [historyError, setHistoryError] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [reopened, setReopened] = useState(false)
  const initialId = initial?.id
  const feedback = useFieldFeedback('closure-error')
  const draft = JSON.stringify([title.trim(), comment.trim(), allDay, startDate, endDate,
    ...(allDay ? [] : [startTime, endTime])])
  const originalDraft = useRef(draft)
  useProtectForm(!reopened && draft !== originalDraft.current, pending)

  useEffect(() => {
    if (!initialId) return
    let active = true
    api.closureHistory(initialId).then(
      (data) => { if (active) setHistory(data) },
      (failure: unknown) => { if (active) setHistoryError(describeError(failure)) },
    )
    return () => { active = false }
  }, [api, initialId, reopened])

  function resetPreview() {
    setPreview(undefined)
    setError('')
  }

  function mode(value: boolean) {
    if (value === allDay) return
    setAllDay(value)
    setEndDate(value || !startDate ? startDate : offsetDay(startDate, 1))
    if (!value && startTime === endTime) { setStartTime('18:00'); setEndTime('01:00') }
    resetPreview()
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    const data: ClosureFields = {
      title: title.trim(), comment, all_day: allDay,
      starts_at: `${startDate}T${allDay ? '00:00' : startTime}`,
      ends_at: allDay ? `${offsetDay(endDate, 1)}T00:00` : `${endDate}T${endTime}`,
    }
    if (!data.title || data.starts_at >= data.ends_at) {
      setError('Укажите название и время окончания позже начала.')
      return
    }
    setPending(true)
    setError('')
    feedback.clear()
    try {
      if (!preview) setPreview(await api.previewClosure(data))
      else {
        await api.saveClosure(data, preview.map((booking) => `${booking.id}:${booking.version}`), initial)
        done()
      }
    } catch (failure) {
      if (!feedback.capture(failure)) setError(describeError(failure))
      setPreview(undefined)
    } finally { setPending(false) }
  }

  async function reopen() {
    if (!initial || !window.confirm('Открыть бронирование на этот период?')) return
    setPending(true)
    setError('')
    try { await api.reopen(initial); setReopened(true); onReopened() }
    catch (failure) { setError(describeError(failure)) }
    finally { setPending(false) }
  }

  const inside = preview?.filter((item) => item.minutes_before == null) ?? []
  const near = preview?.filter((item) => item.minutes_before != null) ?? []

  return <>
    {!reopened && <form className="panel stack closure-editor" onSubmit={submit} onChange={resetPreview}>
      <label>Название мероприятия<Input required maxLength={160} value={title} {...feedback.props('title')}
        disabled={pending} onChange={(event) => { feedback.clear('title'); setTitle(event.target.value) }} /></label>
      {feedback.render('title')}
      <div className="closure-mode" role="group" aria-label="Период закрытия">
        <Button type="button" aria-pressed={!allDay} disabled={pending} onClick={() => mode(false)}>Интервал</Button>
        <Button type="button" aria-pressed={allDay} disabled={pending} onClick={() => mode(true)}>Весь день</Button>
      </div>
      <div className="closure-boundaries">
        <label><span id="closure-start-label">Начало</span><span className="native-picker">
          <span aria-hidden="true">{displayBoundary(startDate, startTime, allDay)}</span>
          <Input type={allDay ? 'date' : 'datetime-local'} aria-labelledby="closure-start-label" required
            {...feedback.props('starts_at')}
            value={allDay ? startDate : (startDate && startTime ? `${startDate}T${startTime}` : '')}
            disabled={pending} onChange={(event) => {
              const date = event.target.value.slice(0, 10)
              feedback.clear('starts_at')
              setStartDate(date)
              if (!allDay) setStartTime(event.target.value.slice(11, 16))
              if (date > endDate) setEndDate(date)
            }} />
        </span></label>
        {feedback.render('starts_at')}
        <label><span id="closure-end-label">Окончание</span><span className="native-picker">
          <span aria-hidden="true">{displayBoundary(endDate, endTime, allDay)}</span>
          <Input type={allDay ? 'date' : 'datetime-local'} aria-labelledby="closure-end-label" required
            {...feedback.props('ends_at')}
            min={allDay ? startDate : (startDate && startTime ? `${startDate}T${startTime}` : undefined)}
            value={allDay ? endDate : (endDate && endTime ? `${endDate}T${endTime}` : '')}
            disabled={pending} onChange={(event) => {
              feedback.clear('ends_at')
              setEndDate(event.target.value.slice(0, 10))
              if (!allDay) setEndTime(event.target.value.slice(11, 16))
            }} />
        </span></label>
        {feedback.render('ends_at')}
      </div>
      <label>Комментарий (необязательно)<Textarea value={comment} maxLength={2000} disabled={pending} {...feedback.props('comment')}
        onChange={(event) => { feedback.clear('comment'); setComment(event.target.value) }} /></label>
      {feedback.render('comment')}
      {preview && <div className="stack" aria-live="polite">
        <div><h3>Брони в закрываемом интервале</h3>
          {inside.length ? <ul>{inside.map((item) => <li key={item.id}>
            {item.date.slice(8)}.{item.date.slice(5, 7)} · {item.time.slice(0, 5)} · {item.name} · гостей: {item.count}
          </li>)}</ul> : <p className="muted">Броней в этом интервале нет.</p>}
        </div>
        {!!near.length && <div className="closure-warning"><strong><TriangleAlert size={16} aria-hidden="true" />
          Возможное пересечение</strong><ul>{near.map((item) => <li key={item.id}>
            {item.time.slice(0, 5)} · {item.name} · гостей: {item.count}<br />До мероприятия {item.minutes_before} мин
          </li>)}</ul></div>}
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      <Button type="submit" variant="primary" disabled={pending}>
        {preview ? (initial ? 'Подтвердить изменения' : 'Подтвердить закрытие') : 'Проверить брони'}
      </Button>
      {initial && <Button type="button" variant="outline" disabled={pending} onClick={reopen}>Открыть бронирование</Button>}
    </form>}
    {reopened && <p role="status">Бронирование на этот период открыто.</p>}
    {initial && <Disclosure className="panel" title="История изменений">
      {historyError && <p className="error">{historyError}</p>}
      <ul className="history-list">{history.map((event) => <li key={event.occurred_at}>
        <strong>{actionLabels[event.action]}</strong><br />{event.actor_name || (event.actor_username && '@' + event.actor_username) || 'Сотрудник'}
        <time dateTime={event.occurred_at}>{bookingHistoryDate(event.occurred_at)}</time>
      </li>)}</ul>
    </Disclosure>}
    {reopened && <Button variant="primary" onClick={done}>К календарю</Button>}
  </>
}
