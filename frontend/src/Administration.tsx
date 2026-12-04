import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import type { Venue } from './api'
import { staffApi, venueApi, type Settings, type Staff } from './bookingApi'

const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
const shortDays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const roles: Record<Staff['role'], string> = { admin: 'Администратор', waiter: 'Официант' }
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось сохранить.'
const employeeName = (person: Staff) => person.display_name || (person.username && '@' + person.username) || 'Сотрудник'

export function Administration({ venue, venues }: {
  venue: Venue; venues: Venue[]; onPick: (venue: Venue) => void
}) {
  const [selected, selectVenue] = useState(venue.id)
  const [settings, setSettings] = useState<Settings>()
  const [staff, setStaff] = useState<Staff[]>([])
  const [id, setId] = useState('')
  const [query, setQuery] = useState('')
  const [role, setRole] = useState<Staff['role']>('waiter')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(false)
  const [openDay, setOpenDay] = useState<number>()
  const api = useMemo(() => venueApi(selected), [selected])

  useEffect(() => {
    let active = true
    api.settings().then((data) => { if (active) setSettings(data) },
      (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api])

  useEffect(() => {
    let active = true
    staffApi.list().then((data) => { if (active) setStaff(data) },
      (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [])

  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    setSettings((current) => current && { ...current, [key]: value })
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!settings) return
    const invalidDay = settings.hours.findIndex((hours) => hours &&
      (!hours.opens || !hours.closes || hours.opens === hours.closes))
    if (invalidDay >= 0) {
      setOpenDay(invalidDay)
      setError(`${days[invalidDay]}: укажите разное время открытия и закрытия.`)
      return
    }
    setError(''); setNotice(''); setPending(true)
    try { setSettings(await api.saveSettings(settings)); setNotice('Настройки сохранены.') }
    catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  async function updateStaff(telegramId?: string) {
    setError(''); setNotice(''); setPending(true)
    try {
      if (telegramId) await staffApi.revoke(telegramId)
      else { await staffApi.grant(id, role); setId(''); setQuery('') }
      setStaff(await staffApi.list())
      setNotice(telegramId ? 'Доступ отозван.' : 'Доступ обновлён.')
    } catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  const search = query.trim().replace(/^@/, '').toLocaleLowerCase('ru')
  const matches = staff.filter((employee) => !search ||
    [employee.display_name, employee.username].some((value) => value?.toLocaleLowerCase('ru').includes(search)))

  return <>
    <div className="venue-switch">{venues.map((item) => <button key={item.id} disabled={pending}
      aria-pressed={selected === item.id} onClick={() => {
        if (selected === item.id) return
        setSettings(undefined); setError(''); setNotice(''); setOpenDay(undefined); selectVenue(item.id)
      }}>{item.name}</button>)}</div>
    {settings ? <form id="venue-settings" className="stack settings-form" onSubmit={save}>
      <details className="panel"><summary>График работы <small>{settings.step} мин · шаг</small></summary>
        <div className="schedule-week">{days.map((day, i) => {
          const hours = settings.hours[i]
          function setHours(value: NonNullable<Settings['hours'][number]> | null) {
            update('hours', settings!.hours.map((entry, index) => index === i ? value : entry))
          }
          return <div key={day} className="schedule-day">
            <button type="button" className="schedule-row"
              aria-expanded={openDay === i} aria-controls={`hours-${i}`}
              aria-label={`${day}, ${hours ? hours.opens + '–' + hours.closes : 'закрыто'}`}
              onClick={() => setOpenDay(openDay === i ? undefined : i)}>
              <strong>{shortDays[i]}</strong>
              <span>{hours ? `${hours.opens}–${hours.closes}` : 'Закрыто'}</span>
              <span aria-hidden="true">{openDay === i ? '⌃' : '›'}</span>
            </button>
            <div className="schedule-editor stack" id={`hours-${i}`} hidden={openDay !== i}>
              <label className="check"><input type="checkbox" checked={hours !== null}
                onChange={(event) => setHours(event.target.checked ? { opens: '12:00', closes: '00:00' } : null)} />
                Заведение работает</label>
              {hours && <>
                <label className="schedule-field">Открытие<input type="time" required disabled={openDay !== i} value={hours.opens}
                  onChange={(event) => setHours({ ...hours, opens: event.target.value })} /></label>
                <label className="schedule-field">Закрытие<input type="time" required disabled={openDay !== i} value={hours.closes}
                  onChange={(event) => setHours({ ...hours, closes: event.target.value })} /></label>
              </>}
            </div>
          </div>
        })}</div>
        <label className="hours">Шаг времени, мин<input type="number" min={5} max={120} required value={settings.step || ''}
          onChange={(event) => update('step', Number(event.target.value))} /></label>
      </details>
      <div className="panel stack"><h2>Уведомления</h2>
        <label><span id="digest-time-label">Время сводки</span><span className="native-picker time-picker">
          <span aria-hidden="true">{settings.digest_at || 'Выберите время'}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
            </svg>
          </span>
          <input type="time" aria-labelledby="digest-time-label" required value={settings.digest_at}
            onChange={(event) => update('digest_at', event.target.value)} />
        </span></label>
        <label>Напомнить за, мин<input type="number" min={1} max={1440} required
          value={settings.reminder_minutes || ''}
          onChange={(event) => update('reminder_minutes', Number(event.target.value))} /></label>
        <label>ID чата<input inputMode="text" pattern="-[1-9][0-9]{0,15}" value={settings.chat_id ?? ''}
          placeholder="-100…" onChange={(event) => update('chat_id', event.target.value || null)} /></label>
      </div>
    </form> : !error && <p role="status">Загружаем настройки…</p>}
    <details className="panel"><summary>Сотрудники</summary>
      <p className="muted">Доступ действует в обоих заведениях.</p>
      <ul className="staff-list">{matches.map((employee) => <li className="summary" key={employee.telegram_id}>
        <button type="button" className="staff-entry" aria-pressed={id === employee.telegram_id}
          disabled={pending} onClick={() => {
            setId(employee.telegram_id)
            setRole(employee.active ? employee.role : 'waiter')
          }}>
          <strong>{employeeName(employee)}</strong>
          {employee.display_name && employee.username && <small>@{employee.username}</small>}
          <small>{employee.active ? roles[employee.role] : 'Ожидает доступ'}</small>
        </button>
        {employee.active && <button disabled={pending} onClick={() => {
          if (window.confirm(`Отозвать доступ у ${employeeName(employee)}?`)) void updateStaff(employee.telegram_id)
        }}>Отозвать</button>}
      </li>)}</ul>
      {search && !matches.length && <p className="muted">Сотрудник не найден.</p>}
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void updateStaff() }}>
        <label>Имя или @username<input value={query} autoComplete="off"
          onChange={(event) => { setQuery(event.target.value); setId('') }} /></label>
        <label>Роль<select value={role} onChange={(event) => setRole(event.target.value as Staff['role'])}>
          <option value="waiter">Официант</option><option value="admin">Администратор</option>
        </select></label>
        <p className="muted">Сотрудник должен сначала нажать /start в боте.</p>
        <button className="primary" disabled={pending || !id}>{staff.find(
          (employee) => employee.telegram_id === id)?.active ? 'Обновить доступ' : 'Выдать доступ'}</button>
      </form>
    </details>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {settings && <div className="bottom-action"><button type="submit" form="venue-settings"
      className="primary" disabled={pending}>Сохранить</button></div>}
  </>
}
