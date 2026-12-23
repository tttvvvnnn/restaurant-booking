import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ChevronDown, Clock } from 'lucide-react'
import type { Venue } from './api'
import { BookingApiError, staffApi, venueApi, type BookingCall, type Settings, type Staff } from './bookingApi'
import { SettingsConflict, type SettingsReview } from './SettingsConflict'
import { useLeaveForm, useProtectForm } from './FormProtection'
import { useFieldFeedback } from './fieldFeedback'
import { days, defaultBookingNotifications, mergeSettings, notificationGroups } from './settingsMerge'
import { Badge } from './components/ui/badge'
import { Button } from './components/ui/button'
import { Disclosure } from './components/ui/disclosure'
import { Input, NativeSelect } from './components/ui/fields'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs'

const shortDays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const roles: Record<Staff['role'], string> = { admin: 'Администратор', waiter: 'Официант' }
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось сохранить.'
const employeeName = (person: Staff) => person.display_name || (person.username && '@' + person.username) || 'Сотрудник'

export function Administration({ venue, venues, version, request, desktop = false }: {
  venue: Venue; venues: Venue[]; version?: string; request: BookingCall; desktop?: boolean
}) {
  const [selected, selectVenue] = useState(venue.id)
  const [settings, setSettings] = useState<Settings>()
  const [base, setBase] = useState<Settings>()
  const [review, setReview] = useState<SettingsReview>()
  const saving = useRef(false)
  const [staff, setStaff] = useState<Staff[]>([])
  const [id, setId] = useState('')
  const [query, setQuery] = useState('')
  const [role, setRole] = useState<Staff['role']>('waiter')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(false)
  const [openDay, setOpenDay] = useState<number>()
  const api = useMemo(() => venueApi(selected, request), [selected, request])
  const staffClient = useMemo(() => staffApi(request), [request])
  const leave = useLeaveForm()
  const feedback = useFieldFeedback('settings-error')
  useProtectForm(Boolean(settings && base && mergeSettings(base, settings, base).changes.length), pending)

  useEffect(() => {
    let active = true
    api.settings().then((data) => { if (active) { setBase(data); setSettings(data) } },
      (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api])

  useEffect(() => {
    let active = true
    staffClient.list().then((data) => { if (active) setStaff(data) },
      (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [staffClient])

  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    feedback.clear(key)
    setSettings((current) => current && { ...current, [key]: value })
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (!settings || !base || pending || review) return
    const invalidDay = settings.hours.findIndex((hours) => hours &&
      (!hours.opens || !hours.closes || hours.opens === hours.closes))
    if (invalidDay >= 0) {
      setOpenDay(invalidDay)
      setError(`${days[invalidDay]}: укажите разное время открытия и закрытия.`)
      return
    }
    void submitSettings(base, settings)
  }

  async function readLatest(snapshot: SettingsReview) {
    setReview(snapshot)
    try { setReview({ ...snapshot, remote: await api.settings() }) }
    catch (failure) {
      setReview({ ...snapshot, loadError: failure instanceof BookingApiError && failure.status !== 0 ? failure.message
        : 'Не удалось загрузить актуальные настройки. Ваши изменения сохранены в форме.' })
    }
  }

  async function submitSettings(expected: Settings, draft: Settings) {
    if (saving.current) return
    saving.current = true
    feedback.clear()
    setError(''); setNotice(''); setPending(true)
    try {
      const saved = await api.saveSettings({ ...draft, version: expected.version })
      setBase(saved); setSettings(saved); setReview(undefined); setNotice('Настройки сохранены.')
    } catch (failure) {
      if (failure instanceof BookingApiError && failure.status === 409 && failure.code === 'settings_version_conflict') {
        await readLatest({ base: expected, local: draft, choices: {} })
      } else {
        setReview(undefined)
        if (!feedback.capture(failure)) setError(message(failure))
      }
    } finally { saving.current = false; setPending(false) }
  }

  function confirmMerge() {
    if (!review?.remote || saving.current) return
    const result = mergeSettings(review.base, review.local, review.remote, review.choices)
    if (!result.ready) return
    setBase(review.remote)
    setSettings(result.merged)
    void submitSettings(review.remote, result.merged)
  }

  async function retryRead() {
    if (!review || saving.current) return
    saving.current = true
    setPending(true)
    try { await readLatest({ ...review, loadError: undefined }) }
    finally { saving.current = false; setPending(false) }
  }

  async function updateStaff(telegramId?: string) {
    if (saving.current) return
    setError(''); setNotice(''); setPending(true)
    try {
      if (telegramId) await staffClient.revoke(telegramId)
      else { await staffClient.grant(id, role); setId(''); setQuery('') }
      setStaff(await staffClient.list())
      setNotice(telegramId ? 'Доступ отозван.' : 'Доступ обновлён.')
    } catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  const search = query.trim().replace(/^@/, '').toLocaleLowerCase('ru')
  const matches = staff.filter((employee) => !search ||
    [employee.display_name, employee.username].some((value) => value?.toLocaleLowerCase('ru').includes(search)))
  const bookingNotifications = { ...defaultBookingNotifications, ...settings?.booking_notifications }

  return <Tabs value={selected} activationMode="manual" className="flex min-w-0 flex-1 flex-col" onValueChange={(id) => {
    if (selected === id || pending || review || saving.current) return
    leave(() => {
      feedback.clear()
      setBase(undefined); setSettings(undefined); setError(''); setNotice(''); setOpenDay(undefined); selectVenue(id)
    })
  }}>
    {!desktop && <TabsList className="venue-switch" aria-label="Заведение">{venues.map((item) =>
      <TabsTrigger key={item.id} value={item.id} disabled={pending}>{item.name}</TabsTrigger>)}</TabsList>}
    <TabsContent value={selected} {...(desktop ? {
      role: 'region', 'aria-labelledby': undefined, 'aria-label': 'Настройки заведения',
    } : {})}>
    {settings ? <form id="venue-settings" className="stack settings-form" inert={pending || Boolean(review)} onSubmit={save}>
      <Disclosure className="panel" defaultOpen={desktop} title={<>График работы <small>{settings.step} мин · шаг</small></>}>
        <div className="schedule-week">{days.map((day, i) => {
          const hours = settings.hours[i]
          function setHours(value: NonNullable<Settings['hours'][number]> | null) {
            update('hours', settings!.hours.map((entry, index) => index === i ? value : entry))
          }
          return <div key={day} className="schedule-day">
            <Button type="button" className="schedule-row"
              aria-expanded={openDay === i} aria-controls={`hours-${i}`}
              aria-label={`${day}, ${hours ? hours.opens + '–' + hours.closes : 'закрыто'}`}
              onClick={() => setOpenDay(openDay === i ? undefined : i)}>
              <strong>{shortDays[i]}</strong>
              <span>{hours ? `${hours.opens}–${hours.closes}` : 'Закрыто'}</span>
              <ChevronDown size={16} aria-hidden="true" className={openDay === i ? 'rotate-180' : ''} />
            </Button>
            <div className="schedule-editor stack" id={`hours-${i}`} hidden={openDay !== i}>
              <label className="check"><input type="checkbox" checked={hours !== null}
                onChange={(event) => setHours(event.target.checked ? { opens: '12:00', closes: '00:00' } : null)} />
                Заведение работает</label>
              {hours && <>
                <label className="schedule-field">Открытие<Input type="time" required disabled={openDay !== i} value={hours.opens}
                  {...feedback.props(`hours.${i}.opens`)}
                  onChange={(event) => setHours({ ...hours, opens: event.target.value })} /></label>
                {feedback.render(`hours.${i}.opens`)}
                <label className="schedule-field">Закрытие<Input type="time" required disabled={openDay !== i} value={hours.closes}
                  {...feedback.props(`hours.${i}.closes`)}
                  onChange={(event) => setHours({ ...hours, closes: event.target.value })} /></label>
                {feedback.render(`hours.${i}.closes`)}
              </>}
            </div>
          </div>
        })}</div>
        {feedback.render('hours')}
        <label className="hours">Интервал бронирования, мин<Input type="number" min={5} max={120} required value={settings.step || ''}
          {...feedback.props('step')}
          onChange={(event) => update('step', Number(event.target.value))} /></label>
        {feedback.render('step')}
      </Disclosure>
      <div className="panel stack"><h2>Уведомления</h2>
        <label className="notification-field"><span id="digest-time-label">Время сводки</span><span className="native-picker time-picker">
          <span aria-hidden="true">{settings.digest_at || 'Выберите время'}
            <Clock aria-hidden="true" />
          </span>
          <Input type="time" aria-labelledby="digest-time-label" required value={settings.digest_at} {...feedback.props('digest_at')}
            onChange={(event) => update('digest_at', event.target.value)} />
        </span></label>
        {feedback.render('digest_at')}
        <label className="notification-field">За сколько минут напомнить<Input type="number" min={1} max={1440} required
          value={settings.reminder_minutes || ''} {...feedback.props('reminder_minutes')}
          onChange={(event) => update('reminder_minutes', Number(event.target.value))} /></label>
        {feedback.render('reminder_minutes')}
        <label className="notification-field">ID чата для уведомлений<Input inputMode="text" pattern="-[1-9][0-9]{0,15}" value={settings.chat_id ?? ''}
          {...feedback.props('chat_id')}
          placeholder="-100…" onChange={(event) => update('chat_id', event.target.value || null)} /></label>
        {feedback.render('chat_id')}
        {notificationGroups.map(([heading, entries], index) => <fieldset key={heading}
          className="booking-event-settings" aria-labelledby={`notification-group-${index}`}>
          <h3 id={`notification-group-${index}`}>{heading}</h3>
          {entries.map(([kind, label]) => <label className="booking-event-switch" key={kind}>
            <span>{label}</span>
            <input className="sr-only" type="checkbox" role="switch" disabled={pending}
              checked={bookingNotifications[kind]}
              onChange={(event) => update('booking_notifications', {
                ...bookingNotifications, [kind]: event.target.checked,
              })} />
            <span className="switch-track" aria-hidden="true" />
          </label>)}
        </fieldset>)}
      </div>
    </form> : !error && <p role="status">Загружаем настройки…</p>}
    </TabsContent>
    <Disclosure className="panel" title="Сотрудники">
      <p className="muted">Доступ действует в обоих заведениях.</p>
      <ul className="staff-list">{matches.map((employee) => <li className="summary" key={employee.telegram_id}>
        <Button type="button" className="staff-entry" aria-pressed={id === employee.telegram_id}
          disabled={pending} onClick={() => {
            setId(employee.telegram_id)
            setRole(employee.active ? employee.role : 'waiter')
          }}>
          <strong>{employeeName(employee)}</strong>
          {employee.display_name && employee.username && <small>@{employee.username}</small>}
          <Badge className="mt-1 bg-tint text-muted">{employee.active ? roles[employee.role] : 'Ожидает доступа'}</Badge>
        </Button>
        {employee.active && <Button disabled={pending} onClick={() => {
          if (window.confirm(`Отозвать доступ у ${employeeName(employee)}?`)) void updateStaff(employee.telegram_id)
        }}>Отозвать</Button>}
      </li>)}</ul>
      {search && !matches.length && <p className="muted">Сотрудник не найден.</p>}
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void updateStaff() }}>
        <label>Имя или @username<Input value={query} autoComplete="off"
          onChange={(event) => { setQuery(event.target.value); setId('') }} /></label>
        <label>Роль<NativeSelect value={role} onChange={(event) => setRole(event.target.value as Staff['role'])}>
          <option value="waiter">Официант</option><option value="admin">Администратор</option>
        </NativeSelect></label>
        <p className="muted">Сотрудник должен сначала нажать /start в боте.</p>
        <Button type="submit" variant="primary" className="primary" disabled={pending || !id}>{staff.find(
          (employee) => employee.telegram_id === id)?.active ? 'Обновить доступ' : 'Выдать доступ'}</Button>
      </form>
    </Disclosure>
    {review && <SettingsConflict review={review} pending={pending}
      choose={(key, side) => setReview({ ...review, choices: { ...review.choices, [key]: side } })}
      confirm={confirmMerge} close={() => setReview(undefined)} retry={retryRead} />}
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {(settings || version) && <div className="bottom-action">
      {settings && <Button variant="primary" type="submit" form="venue-settings"
        className="primary" disabled={pending}>Сохранить</Button>}
      {version && <small className="mt-2 block text-right text-xs text-muted tabular-nums">Версия {version}</small>}
    </div>}
  </Tabs>
}
