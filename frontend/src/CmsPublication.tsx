import { useEffect, useRef, useState } from 'react'
import { BookingApiError, type BookingCall } from './bookingApi'
import { publicationLines, sectionNames, type SectionChange } from './cmsPublicationDiff'
import type { CmsPreview, CmsSection, CmsSite } from './cmsApi'
import { Sheet, SheetTitle } from './components/ui/sheet'

type Entry = { version: string; publishedAt: string | null; publishedBy: string | null;
  sections: string[]; current: boolean; summary: string }
type Backup = { id: string; savedAt: string; savedBy: string | null }
type State = { publishedEntries?: Record<string, string[]>; version: string; changed: string[]; history: Entry[]; backups?: Backup[]; domain?: string | null }
type Revisions = Record<string, number>
type Diff = { version: string; sections: string[]; changes: SectionChange[]; domain?: string | null }
type Plan = Diff & { id: string; requestId: string }
type Props = { request: BookingCall; site: CmsSite; active: string; locked: boolean; dirty: boolean
  ready: boolean; revisionKey: string; flush: () => Promise<Revisions | undefined>
  onChanged: (keys: string[]) => void; onPublishedEntries: (ids: Record<string, string[]>) => void; restore: (rows: CmsSection[]) => void; preview: (preview: CmsPreview, version: string) => void }

const name = (key: string) => sectionNames[key] ?? 'Раздел'
const date = (value: string | null) => value ? new Date(value).toLocaleString('ru') : 'Дата неизвестна'

function Summary({ diff }: { diff: Diff }) {
  const groups = diff.changes.map(change => ({ key: change.section, lines: publicationLines(change) }))
  const count = groups.reduce((sum, group) => sum + group.lines.length, 0)
  return <>
    <p>{count ? 'Изменений: ' + count : 'Различий в содержимом нет.'}</p>
    {groups.map(({ key, lines }) => <details className="cms-publication-group" key={key} open={count <= 12}>
      <summary>{name(key)} · {lines.length}</summary>
      <ul>{lines.map(({ label, before, after }, index) => <li key={index}>
        <strong>{label}</strong>
        <span>{before}{before && after ? ' → ' : ''}{after}</span>
      </li>)}</ul>
    </details>)}
  </>
}

export function CmsPublication({ request, site, active, locked, dirty, ready, revisionKey, flush, onChanged, onPublishedEntries, restore, preview }: Props) {
  const base = '/cms/sites/' + encodeURIComponent(site.id)
  const [state, setState] = useState<State>()
  const [loadError, setLoadError] = useState(false)
  const [reload, setReload] = useState(0)
  const [panel, setPanel] = useState<'publish' | 'history'>()
  const [selected, setSelected] = useState<string[]>([])
  const [plan, setPlan] = useState<Plan>()
  const [compare, setCompare] = useState<Diff>()
  const [confirmRestore, setConfirmRestore] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const flight = useRef(false)
  const mutation = useRef<AbortController | null>(null)

  useEffect(() => () => mutation.current?.abort(), [])
  useEffect(() => {
    if (!ready || dirty) return
    const controller = new AbortController()
    void request<State>(base + '/publications', 'GET', undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) { setState(result); setLoadError(false); onChanged(result.changed); onPublishedEntries(result.publishedEntries ?? {}) }
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true)
    })
    return () => controller.abort()
  }, [base, dirty, onChanged, onPublishedEntries, ready, reload, request, revisionKey])

  function close() {
    if (flight.current) return
    setPanel(undefined)
    setPlan(undefined)
    setCompare(undefined)
    setConfirmRestore(undefined)
    setError('')
  }

  async function run(action: (signal: AbortSignal) => Promise<void>, fallback: string) {
    if (flight.current) return
    flight.current = true
    setBusy(true)
    setError('')
    const controller = new AbortController()
    mutation.current = controller
    try {
      await action(controller.signal)
    } catch (reason) {
      if (controller.signal.aborted) return
      if (reason instanceof BookingApiError && reason.status === 409) {
        setError('Данные изменились. Закройте подтверждение и проверьте актуальные правки.')
        setPlan(undefined)
        setReload(current => current + 1)
      } else {
        const detail = reason instanceof BookingApiError ? reason.details as { message?: string } : undefined
        setError(detail?.message ?? fallback)
      }
    } finally {
      flight.current = false
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const changed = state?.changed ?? []
  const domain = plan?.domain ?? state?.domain
  const current = state?.history.find(entry => entry.current)
  const selectCurrent = () => setSelected(changed.includes(active) ? [active] : [])
  const refresh = () => setReload(count => count + 1)
  const closed = () => { setPanel(undefined); setPlan(undefined); setCompare(undefined); setConfirmRestore(undefined) }

  if (!ready) return null
  return <>
    <section className="cms-editor-group" aria-label="Публикация">
    <strong>Публикация</strong>
    {state && <span className="cms-status" role="status">{changed.length
      ? 'Неопубликованных разделов: ' + changed.length
      : 'Опубликовано'}</span>}
    <small>Публикация обновит сайт.</small>
    <div className="cms-actions">
    {loadError && <button className="secondary" onClick={refresh}>Проверить публикации</button>}
    {state && <>
      <button className="secondary" disabled={locked || loadError} onClick={() => {
        setNotice(''); setPanel('history')
      }}>История публикаций</button>
      <button className="cms-publish-button" disabled={locked || loadError || (!changed.length && !dirty)}
        onClick={() => { setNotice(''); selectCurrent(); setPanel('publish') }}>Опубликовать</button>
    </>}
    </div>
    {current?.publishedAt && <details className="cms-editor-details"><summary>Последняя публикация</summary>
      <small>{date(current.publishedAt)}{current.publishedBy && ' · ' + current.publishedBy}</small>
    </details>}
    {notice && <span role="status">{notice}</span>}
    </section>
    {panel && <Sheet onClose={close} className="cms-work cms-publication-sheet">
      <SheetTitle>{panel === 'publish' ? 'Публикация сайта' : 'История публикаций'}</SheetTitle>
      <p>{site.name}{domain && ' · ' + domain}{!domain && panel === 'publish' && ' · Текущая версия ' + state?.version}</p>
      {error && <p className="cms-notice" role="alert">{error}</p>}
      {busy && <p role="status">{plan ? 'Публикуется…' : 'Выполняется…'}</p>}
      {panel === 'publish' ? plan ? <>
        <p>Разделы: {plan.sections.map(name).join(', ')}</p>
        <Summary diff={plan} />
        <button className="cms-publish-button" disabled={busy} onClick={() => void run(async signal => {
          await request<Entry>(base + '/publish-plans/' + encodeURIComponent(plan.id) + '/publish',
            'POST', undefined, signal, { 'Idempotency-Key': plan.requestId })
          if (!signal.aborted) { closed(); setNotice('Сайт опубликован.'); refresh() }
        }, 'Не удалось подтвердить публикацию. Повторите попытку в этой панели.')}>Подтвердить публикацию</button>
      </> : <>
        <div className="cms-actions">
          <button className="secondary" disabled={busy || !changed.includes(active)} onClick={selectCurrent}>Выбрать текущий раздел</button>
          <button className="secondary" disabled={busy || !changed.length} onClick={() => setSelected(changed)}>Выбрать все изменённые</button>
        </div>
        <fieldset className="cms-publication-checks" disabled={busy}>
          <legend>Выберите разделы</legend>
          {changed.map(key => <label key={key}>
            <input type="checkbox" checked={selected.includes(key)} onChange={event => {
              setSelected(items => event.target.checked ? [...items, key] : items.filter(item => item !== key))
            }} /> {name(key)}
          </label>)}
          {!changed.length && <p>В сохранённом черновике нет изменений. Сохраните текущие правки, чтобы проверить их.</p>}
        </fieldset>
        <button className="primary" disabled={busy || (!selected.length && !dirty)} onClick={() => void run(async signal => {
          const revisions = await flush()
          if (!revisions || signal.aborted) { setError('Сначала завершите сохранение черновика.'); return }
          const latest = await request<State>(base + '/publications', 'GET', undefined, signal)
          setState(latest)
          onChanged(latest.changed)
          onPublishedEntries(latest.publishedEntries ?? {})
          if (dirty || !selected.length) {
            setSelected(latest.changed.includes(active) ? [active] : [])
            return
          }
          const result = await request<Diff & { id: string }>(base + '/publish-plans', 'POST', {
            sections: selected, revisions,
          }, signal)
          if (!signal.aborted) setPlan({ ...result, requestId: crypto.randomUUID() })
        }, 'Не удалось подготовить сравнение.')}>{dirty ? 'Сохранить и проверить правки' : 'Проверить изменения'}</button>
      </> : <>
        {confirmRestore && <section className="cms-publication-group">
          <h3>Восстановить в черновик?</h3>
          <p>Текущий черновик будет сохранён в истории восстановления. Публичный сайт останется на текущей версии.</p>
          <div className="cms-actions">
            <button className="primary" disabled={busy} onClick={() => void run(async signal => {
              const revisions = await flush()
              if (!revisions || signal.aborted) { setError('Сначала завершите сохранение черновика.'); return }
              const rows = await request<CmsSection[]>(base + '/publications/' + encodeURIComponent(confirmRestore) + '/restore',
                'POST', { revisions }, signal)
              if (!signal.aborted) { restore(rows); closed(); setNotice('Версия восстановлена в черновик.'); refresh() }
            }, 'Не удалось восстановить версию.')}>Подтвердить восстановление</button>
            <button className="secondary" disabled={busy} onClick={() => setConfirmRestore(undefined)}>Отмена</button>
          </div>
        </section>}
        {compare && <section className="cms-publication-group"><h3>Сравнение с текущей версией</h3><Summary diff={compare} /></section>}
        <ol className="cms-publication-history">
          {state?.history.map(entry => <li key={entry.version}>
            <strong>{entry.current ? 'Текущая версия · ' : 'Версия '}{entry.version}</strong>
            <p>{date(entry.publishedAt)}{entry.publishedBy && ' · ' + entry.publishedBy}</p>
            <p>{entry.summary}{entry.sections.length > 0 && ' · ' + entry.sections.map(name).join(', ')}</p>
            <div className="cms-actions">
              <button className="secondary" disabled={busy} onClick={() => void run(async signal => {
                const result = await request<Diff>(base + '/publications/' + encodeURIComponent(entry.version) + '/compare', 'GET', undefined, signal)
                if (!signal.aborted) setCompare(result)
              }, 'Не удалось сравнить версии.')}>Сравнить</button>
              <button className="secondary" disabled={busy} onClick={() => void run(async signal => {
                const result = await request<CmsPreview>(base + '/publications/' + encodeURIComponent(entry.version) + '/preview', 'POST', undefined, signal)
                if (!signal.aborted) { closed(); preview(result, entry.version) }
              }, 'Не удалось открыть предпросмотр версии.')}>Предпросмотр версии</button>
              <button className="secondary" disabled={busy} onClick={() => setConfirmRestore(entry.version)}>Восстановить в черновик</button>
            </div>
          </li>)}
        </ol>
        {!!state?.backups?.length && <section className="cms-publication-group">
          <h3>Сохранённые черновики</h3>
          <ul>{state.backups.map(entry => <li key={entry.id}>
            {date(entry.savedAt)}{entry.savedBy && ' · ' + entry.savedBy}{' '}
            <button className="secondary" disabled={busy} onClick={() => setConfirmRestore(entry.id)}>Восстановить черновик</button>
          </li>)}</ul>
        </section>}
      </>}
      <button className="secondary" disabled={busy} onClick={close}>{panel === 'publish' ? 'Отмена' : 'Закрыть'}</button>
    </Sheet>}
  </>
}
