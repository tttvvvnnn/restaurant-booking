import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import type { Venue } from './api'
import { staffApi, venueApi, type Settings, type Staff } from './bookingApi'

const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
const roles: Record<Staff['role'], string> = { admin: 'Администратор', waiter: 'Официант' }
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось сохранить.'

export function Administration({ venue, venues }: {
  venue: Venue; venues: Venue[]; onPick: (venue: Venue) => void
}) {
  const [selected, selectVenue] = useState(venue.id)
  const [settings, setSettings] = useState<Settings>()
  const [staff, setStaff] = useState<Staff[]>([])
  const [id, setId] = useState('')
  const [role, setRole] = useState<Staff['role']>('waiter')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(false)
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
    setError(''); setNotice(''); setPending(true)
    try { setSettings(await api.saveSettings(settings)); setNotice('Настройки сохранены.') }
    catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  async function updateStaff(telegramId?: string) {
    setError(''); setNotice(''); setPending(true)
    try {
      if (telegramId) await staffApi.revoke(telegramId)
      else { await staffApi.grant(id, role); setId('') }
      setStaff(await staffApi.list())
      setNotice(telegramId ? 'Доступ отозван.' : 'Доступ обновлён.')
    } catch (failure) { setError(message(failure)) }
    finally { setPending(false) }
  }

  return <>
    <div className="venue-switch">{venues.map((item) => <button key={item.id} disabled={pending}
      aria-pressed={selected === item.id} onClick={() => {
        if (selected === item.id) return
        setSettings(undefined); setError(''); setNotice(''); selectVenue(item.id)
      }}>{item.name}</button>)}</div>
    {settings ? <form id="venue-settings" className="stack settings-form" onSubmit={save}>
      <details className="panel"><summary>График работы <small>{settings.step} мин · шаг</small></summary>
        <div className="stack">{days.map((day, i) => {
          const hours = settings.hours[i]
          function setHours(value: NonNullable<Settings['hours'][number]> | null) {
            update('hours', settings!.hours.map((entry, index) => index === i ? value : entry))
          }
          return <div key={day} className="stack hours">
            <label className="check"><input type="checkbox" checked={hours !== null}
              onChange={(event) => setHours(event.target.checked ? { opens: '12:00', closes: '00:00' } : null)} />{day}</label>
            {hours && <div className="venue-switch"><label>Открытие<input type="time" required value={hours.opens}
              onChange={(event) => setHours({ ...hours, opens: event.target.value })} /></label>
              <label>Закрытие<input type="time" required value={hours.closes}
                onChange={(event) => setHours({ ...hours, closes: event.target.value })} /></label></div>}
          </div>
        })}</div>
        <label className="hours">Шаг времени, мин<input type="number" min={5} max={120} required value={settings.step || ''}
          onChange={(event) => update('step', Number(event.target.value))} /></label>
      </details>
      <div className="panel stack"><h2>Уведомления</h2>
        <label>Время сводки<input type="time" required value={settings.digest_at}
          onChange={(event) => update('digest_at', event.target.value)} /></label>
        <label>Напомнить за, мин<input type="number" min={1} max={1440} required
          value={settings.reminder_minutes || ''}
          onChange={(event) => update('reminder_minutes', Number(event.target.value))} /></label>
        <label>ID чата<input inputMode="text" pattern="-[1-9][0-9]{0,15}" value={settings.chat_id ?? ''}
          placeholder="-100…" onChange={(event) => update('chat_id', event.target.value || null)} /></label>
      </div>
    </form> : !error && <p role="status">Загружаем настройки…</p>}
    <details className="panel"><summary>Сотрудники</summary>
      <p className="muted">Доступ действует в обоих заведениях.</p>
      <ul className="staff-list">{staff.map((employee) => <li className="summary" key={employee.telegram_id}>
        <span>{employee.telegram_id}<small>{roles[employee.role]}</small></span>
        <button disabled={pending} onClick={() => {
          if (window.confirm(`Отозвать доступ у ${employee.telegram_id}?`)) void updateStaff(employee.telegram_id)
        }}>Отозвать</button>
      </li>)}</ul>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void updateStaff() }}>
        <label>Telegram ID<input value={id} required inputMode="numeric" pattern="[1-9][0-9]{0,15}"
          onChange={(event) => setId(event.target.value)} /></label>
        <label>Роль<select value={role} onChange={(event) => setRole(event.target.value as Staff['role'])}>
          <option value="waiter">Официант</option><option value="admin">Администратор</option>
        </select></label>
        <button disabled={pending}>Обновить доступ</button>
      </form>
    </details>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {settings && <div className="bottom-action"><button type="submit" form="venue-settings"
      className="primary" disabled={pending}>Сохранить</button></div>}
  </>
}
