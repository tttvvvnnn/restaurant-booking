import { useEffect, useState } from 'react'
import { BookingApiError, type BookingCall } from './bookingApi'

type Media = {
  id: string
  name: string
  kind: 'image' | 'pdf'
  alt: string
  focus?: { x: number; y: number }
  bytes: number
  width?: number
  height?: number
}

export function CmsMediaLibrary({ site, request }: { site: string; request: BookingCall }) {
  const [files, setFiles] = useState<Media[]>([])
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [grid, setGrid] = useState(true)
  const [editing, setEditing] = useState<Media>()
  const [sort, setSort] = useState('name')
  const [usage, setUsage] = useState<Record<string, string[]>>({})
  const [usageFilter, setUsageFilter] = useState('')
  const [uploading, setUploading] = useState<{ done: number; total: number }>()
  const [error, setError] = useState('')
  const path = '/cms/sites/' + encodeURIComponent(site) + '/media'

  useEffect(() => {
    const controller = new AbortController()
    request<Media[]>(path, 'GET', undefined, controller.signal).then(setFiles).catch(() => {
      if (!controller.signal.aborted) setError('Не удалось загрузить медиатеку.')
    })
    return () => controller.abort()
  }, [path, request])

  const editingId = editing?.id
  useEffect(() => {
    const controller = new AbortController()
    async function loadUsage() {
      const targets = usageFilter ? files : files.filter(file => file.id === editingId)
      for (const { id } of targets) {
        try {
          const references = await request<string[]>(path + '/' + id + '/usage', 'GET', undefined, controller.signal)
          setUsage(current => ({ ...current, [id]: references }))
        } catch {
          if (!controller.signal.aborted) setError('Не удалось проверить места использования.')
          break
        }
      }
    }
    void loadUsage()
    return () => controller.abort()
  }, [editingId, files, path, request, usageFilter])

  async function upload(selected: FileList | File[]) {
    const queue = Array.from(selected)
    if (!queue.length || uploading) return
    setError('')
    setUploading({ done: 0, total: queue.length })
    const rejected: string[] = []
    for (const [index, file] of queue.entries()) {
      try {
        const media = await request<Media>(path, 'POST', file, undefined, { 'X-File-Name': encodeURIComponent(file.name) })
        setFiles(current => [...current.filter(entry => entry.id !== media.id), media])
      } catch {
        rejected.push(file.name)
      }
      setUploading({ done: index + 1, total: queue.length })
    }
    setUploading(undefined)
    if (rejected.length) setError('Не удалось загрузить: ' + rejected.join(', '))
  }

  async function saveMetadata() {
    if (!editing) return
    try {
      const updated = await request<Media>(path + '/' + editing.id, 'PATCH', { name: editing.name, alt: editing.alt, focus: editing.focus })
      setFiles(current => current.map(file => file.id === updated.id ? updated : file))
      setEditing(undefined)
    } catch (failure) {
      setError(failure instanceof BookingApiError ? failure.message : 'Не удалось сохранить сведения.')
    }
  }

  async function remove(file: Media) {
    if (!window.confirm('Удалить файл «' + file.name + '»?')) return
    setError('')
    try {
      await request<void>(path + '/' + file.id, 'DELETE')
      setFiles(current => current.filter(entry => entry.id !== file.id))
      if (editing?.id === file.id) setEditing(undefined)
    } catch (failure) {
      const detail = failure instanceof BookingApiError ? failure.details : undefined
      if (detail && typeof detail === 'object' && 'code' in detail && detail.code === 'cms_media_in_use' &&
          'message' in detail && typeof detail.message === 'string') {
        setError('Файл используется. ' + detail.message)
      } else {
        setError('Не удалось удалить файл.')
      }
    }
  }

  const visible = files.filter(file => (!kind || file.kind === kind) &&
    file.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) &&
    (!usageFilter || usage[file.id] !== undefined && Boolean(usage[file.id].length) === (usageFilter === 'used')))
    .sort((a, b) => sort === 'size' ? b.bytes - a.bytes : a.name.localeCompare(b.name, 'ru'))

  return <section className="cms-panel cms-media-library">
    <div className="cms-actions cms-filters">
      <label>Поиск <input value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>Тип <select value={kind} onChange={event => setKind(event.target.value)}>
        <option value="">Все типы</option><option value="image">Изображения</option><option value="pdf">PDF</option>
      </select></label>
      <label>Использование <select value={usageFilter} onChange={event => setUsageFilter(event.target.value)}>
        <option value="">Все файлы</option><option value="used">Используются</option><option value="free">Свободные</option>
      </select></label>
      <label>Сортировка <select value={sort} onChange={event => setSort(event.target.value)}>
        <option value="name">По названию</option><option value="size">По размеру</option>
      </select></label>
      <button className="secondary" onClick={() => setGrid(!grid)}>{grid ? 'Список' : 'Сетка'}</button>
    </div>
    <div className="cms-upload" onDragOver={event => event.preventDefault()} onDrop={event => {
      event.preventDefault()
      void upload(event.dataTransfer.files)
    }}>
      <label>Перетащите файлы сюда или выберите
        <input type="file" multiple accept=".jpg,.jpeg,.png,.webp,.pdf" disabled={Boolean(uploading)}
          onChange={event => {
            if (event.target.files) void upload(event.target.files)
            event.target.value = ''
          }} />
      </label>
      {uploading && <progress aria-label="Прогресс загрузки" value={uploading.done} max={uploading.total} />}
    </div>
    {error && <p role="alert">{error}</p>}
    <div style={grid ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 230px), 1fr))', gap: 12 } : undefined}>
      {visible.map(file =>
        <article className="cms-panel cms-media-item" key={file.id}>
          {file.kind === 'image' && <img loading="lazy" alt="" width={160}
            src={'/api/v1' + path + '/' + file.id + '/thumb'} />}
          <div className="cms-file-heading"><strong>{file.name}</strong>
          <a href={'/api/v1' + path + '/' + file.id + '/original'}
            target="_blank" rel="noreferrer">Оригинал ↗</a></div>
          <p>{Math.ceil(file.bytes / 1024)} КБ {file.width && file.height ? ' · ' + file.width + ' × ' + file.height : ''}</p>
          <div className="cms-actions">
          <button className="secondary" onClick={() => void navigator.clipboard.writeText(file.id)}>Копировать ID</button>
          <button className="secondary" onClick={() => setEditing(file)}>Сведения</button>
          <button className="secondary" onClick={() => void remove(file)}>Удалить</button>
          </div>
          {editing?.id === file.id && <form onSubmit={event => { event.preventDefault(); void saveMetadata() }}>
            <label>Название <input required maxLength={255} value={editing.name}
              onChange={event => setEditing({ ...editing, name: event.target.value })} /></label>
            <label>Alt-текст <input maxLength={400} value={editing.alt}
              onChange={event => setEditing({ ...editing, alt: event.target.value })} /></label>
            {editing.kind === 'image' && <img alt={editing.alt} width={160} height={100}
              src={'/api/v1' + path + '/' + file.id + '/thumb'}
              style={{ objectFit: 'cover', objectPosition: (editing.focus?.x ?? 50) + '% ' + (editing.focus?.y ?? 50) + '%' }} />}
            {editing.kind === 'image' && (['x', 'y'] as const).map(axis => <label key={axis}>
              {axis === 'x' ? 'Фокус по горизонтали' : 'Фокус по вертикали'}
              <input type="range" min={0} max={100} value={editing.focus?.[axis] ?? 50}
                onChange={event => setEditing({ ...editing, focus: {
                  x: editing.focus?.x ?? 50, y: editing.focus?.y ?? 50, [axis]: Number(event.target.value),
                } })} />
            </label>)}
            <strong>Места использования</strong>
            {usage[file.id]?.length ? <ul>{usage[file.id].map(reference => <li key={reference}>{reference}</li>)}</ul>
              : <p>{usage[file.id] ? 'Ссылок нет' : 'Проверяем ссылки…'}</p>}
            {site !== "chooser" && <button type="submit" className="primary">Сохранить</button>}
            <button type="button" className="secondary" onClick={() => setEditing(undefined)}>Закрыть</button>
          </form>}
        </article>)}
    </div>
  </section>
}
