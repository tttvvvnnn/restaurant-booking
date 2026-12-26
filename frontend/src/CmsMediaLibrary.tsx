import { useEffect, useState } from 'react'
import { BookingApiError, type BookingCall } from './bookingApi'

type Media = {
  id: string
  name: string
  kind: 'image' | 'pdf'
  alt: string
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
      const updated = await request<Media>(path + '/' + editing.id, 'PATCH', { name: editing.name, alt: editing.alt })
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
    file.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .sort((a, b) => sort === 'size' ? b.bytes - a.bytes : a.name.localeCompare(b.name, 'ru'))

  return <section className="cms-panel">
    <div className="cms-actions">
      <label>Поиск <input value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>Тип <select value={kind} onChange={event => setKind(event.target.value)}>
        <option value="">Все типы</option><option value="image">Изображения</option><option value="pdf">PDF</option>
      </select></label>
      <label>Сортировка <select value={sort} onChange={event => setSort(event.target.value)}>
        <option value="name">По названию</option><option value="size">По размеру</option>
      </select></label>
      <button className="secondary" onClick={() => setGrid(!grid)}>{grid ? 'Список' : 'Сетка'}</button>
    </div>
    <div className="cms-notice" onDragOver={event => event.preventDefault()} onDrop={event => {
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
    <div style={grid ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 } : undefined}>
      {visible.map(file =>
        <article className="cms-panel" key={file.id}>
          {file.kind === 'image' && <img loading="lazy" alt="" width={160}
            src={'/api/v1' + path + '/' + file.id + '/thumb'} />}
          <strong>{file.name}</strong>
          <a href={'/api/v1' + path + '/' + file.id + '/original'}
            target="_blank" rel="noreferrer">Оригинал</a>
          <p>{Math.ceil(file.bytes / 1024)} КБ {file.width && file.height ? ' · ' + file.width + ' × ' + file.height : ''}</p>
          <button className="secondary" onClick={() => void navigator.clipboard.writeText(file.id)}>Копировать ID</button>
          <button className="secondary" onClick={() => setEditing(file)}>Сведения</button>
          <button className="secondary" onClick={() => void remove(file)}>Удалить</button>
          {editing?.id === file.id && <form onSubmit={event => { event.preventDefault(); void saveMetadata() }}>
            <label>Название <input required maxLength={255} value={editing.name}
              onChange={event => setEditing({ ...editing, name: event.target.value })} /></label>
            <label>Alt-текст <input maxLength={400} value={editing.alt}
              onChange={event => setEditing({ ...editing, alt: event.target.value })} /></label>
            <button type="submit" className="primary">Сохранить</button>
            <button type="button" className="secondary" onClick={() => setEditing(undefined)}>Закрыть</button>
          </form>}
        </article>)}
    </div>
  </section>
}
