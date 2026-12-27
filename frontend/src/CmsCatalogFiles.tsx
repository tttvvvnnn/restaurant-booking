import { useEffect, useState } from 'react'
import { BookingApiError, type BookingCall } from './bookingApi'
import type { CmsSection } from './cmsApi'
import './cms.css'

type Pdf = { id: string; name: string; kind: string }

export function CmsPdf({ site, request, value, onChange }: {
  site: string; request: BookingCall; value?: string; onChange: (value: string) => void
}) {
  const [files, setFiles] = useState<Pdf[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const path = '/cms/sites/' + encodeURIComponent(site) + '/media'
  useEffect(() => {
    const controller = new AbortController()
    request<Pdf[]>(path, 'GET', undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setFiles(result.filter(file => file.kind === 'pdf'))
    }).catch(() => { if (!controller.signal.aborted) setError('Не удалось загрузить список PDF.') })
    return () => controller.abort()
  }, [path, request])
  const existing = value && files.find(file => file.id + '.pdf' === value)
  return <section className="desk-card cms-pdf">
    <h2>PDF-меню</h2>
    <label className="cms-field">Текущий документ
      <select value={value ?? "published"} onChange={event => onChange(event.target.value)} disabled={busy}>
        {value === undefined && <option value="published" disabled>Документ из опубликованной версии</option>}
        <option value="">Не показывать PDF</option>
        {value && !existing && <option value={value}>{value}</option>}
        {files.map(file => <option key={file.id} value={file.id + '.pdf'}>{file.name}</option>)}
      </select>
    </label>
    {existing && <a className="secondary" target="_blank" rel="noreferrer"
      href={'/api/v1' + path + '/' + existing.id + '/document'}>Открыть PDF ↗</a>}
    <label className="cms-field cms-upload">Загрузить PDF
      <input type="file" accept=".pdf,application/pdf" disabled={busy} onChange={event => {
        const file = event.target.files?.[0]
        if (!file) return
        setBusy(true)
        setError('')
        event.target.value = ''
        void request<Pdf>(path, 'POST', file, undefined, { 'X-File-Name': encodeURIComponent(file.name) })
          .then(result => {
            if (result.kind !== 'pdf') throw Error('Unsupported file')
            setFiles(current => [...current.filter(entry => entry.id !== result.id), result])
            onChange(result.id + '.pdf')
          }).catch(() => setError('Не удалось загрузить PDF. Проверьте формат и размер файла.'))
          .finally(() => setBusy(false))
      }} />
    </label>
    {busy && <p role="status">Загружаем PDF…</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}

type Preview = { token: string | null; errors: { row: number; field: string; message: string }[];
  new?: number; changed?: number; unchanged?: number; invalid: number; removed?: { id: string; title: string }[] }

export function CmsExcel({ site, catalog, request, locked, onApply }: {
  site: string; catalog: string; request: BookingCall; locked: boolean; onApply: (saved: CmsSection) => void
}) {
  const [file, setFile] = useState<File>()
  const [mode, setMode] = useState<'merge' | 'replace'>('merge')
  const [preview, setPreview] = useState<Preview>()
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const path = '/cms/sites/' + encodeURIComponent(site) + '/catalog/' + encodeURIComponent(catalog) + '/excel'
  const reset = () => { setPreview(undefined); setConfirmed(false); setError(''); setNotice('') }
  async function submit(action: 'preview' | 'apply') {
    if (!file || busy || locked) return
    setBusy(true)
    setError('')
    try {
      if (action === 'preview') {
        setPreview(await request<Preview>(path + '/preview?mode=' + mode, 'POST', file))
        setConfirmed(false)
      } else {
        if (!preview?.token) return
        const saved = await request<CmsSection>(path + '/apply?mode=' + mode + '&confirmed=' + confirmed, 'POST', file, undefined,
          { 'X-CMS-Excel-Preview': preview.token })
        reset()
        setNotice('Импорт сохранён в черновик.')
        onApply(saved)
      }
    } catch (failure) {
      setError(failure instanceof BookingApiError && failure.status === 409
        ? 'Черновик или файл изменился. Повторите проверку.'
        : 'Не удалось обработать книгу. Проверьте формат и размер.')
    } finally { setBusy(false) }
  }
  return <details className="desk-card">
    <summary>Импорт и выгрузка Excel</summary>
    <div className="cms-actions">
      <a href={'/api/v1' + path + '/template'}>Скачать шаблон</a>
      <a href={'/api/v1' + path + '/export'}>Выгрузить каталог</a>
    </div>
    <label className="cms-field">Книга Excel
      <input type="file" accept=".xlsx" disabled={busy}
        onChange={event => { setFile(event.target.files?.[0]); reset() }} />
    </label>
    <label className="cms-field">Режим
      <select value={mode} disabled={busy} onChange={event => {
        setMode(event.target.value === 'replace' ? 'replace' : 'merge'); reset()
      }}>
        <option value="merge">Добавить и обновить</option>
        <option value="replace">Полностью заменить</option>
      </select>
    </label>
    <button className="secondary" disabled={!file || busy || locked} onClick={() => void submit('preview')}>Проверить файл</button>
    {busy && <p role="status">Обрабатываем книгу…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {preview && <section>
      <h3>Предварительный просмотр</h3>
      <p>Новые {preview.new ?? '—'} · Изменённые {preview.changed ?? '—'} · Без изменений {preview.unchanged ?? '—'} · Ошибки {preview.invalid}</p>
      {!!preview.errors.length && <ul>{preview.errors.map((error, index) =>
        <li key={index}>Строка {error.row} · {error.field} · {error.message}</li>)}</ul>}
      {mode === 'replace' && <><h4>Удаляемые позиции</h4>
        {preview.removed?.length ? <ul>{preview.removed.map(item => <li key={item.id}>{item.title}</li>)}</ul> : <p>Нет</p>}
        <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          Подтверждаю полную замену каталога</label>
      </>}
      <button className="primary" disabled={!preview.token || busy || locked || mode === 'replace' && !confirmed}
        onClick={() => void submit('apply')}>Применить к черновику</button>
    </section>}
  </details>
}
