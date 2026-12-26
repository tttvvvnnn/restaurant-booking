import { useEffect, useState } from 'react'
import type { BookingCall } from './bookingApi'

type Image = { id: string; name: string; kind: string }

export function CmsImagePicker({ site, request, onSelect, multiple = false }: {
  site: string
  request: BookingCall
  onSelect: (ids: string[]) => void
  multiple?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [photos, setPhotos] = useState<Image[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [error, setError] = useState(false)
  const path = '/cms/sites/' + encodeURIComponent(site) + '/media'
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    request<Image[]>(path, 'GET', undefined, controller.signal)
      .then(items => setPhotos(items.filter(item => item.kind === 'image')))
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [open, path, request])

  return <>
    <button className="secondary" type="button" onClick={() => {
      setSelected([])
      setError(false)
      setOpen(!open)
    }}>{open ? 'Закрыть медиатеку' : 'Выбрать из медиатеки'}</button>
    {open && <div className="cms-panel">
      <label>Поиск изображений <input value={query} onChange={event => setQuery(event.target.value)} /></label>
      {error && <p role="alert">Медиатека недоступна.</p>}
      <div className="cms-actions">
        {photos.filter(photo => photo.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(photo =>
          <button key={photo.id} type="button" className="secondary" aria-pressed={selected.includes(photo.id)}
            onClick={() => setSelected(current => multiple
              ? current.includes(photo.id) ? current.filter(id => id !== photo.id) : [...current, photo.id]
              : [photo.id])}>
            <img src={'/api/v1' + path + '/' + photo.id + '/thumb'} width={120} loading="lazy" alt="" />
            <span>{photo.name}</span>
          </button>)}
      </div>
      <button className="primary" type="button" disabled={!selected.length} onClick={() => {
        onSelect(selected)
        setOpen(false)
      }}>Применить</button>
    </div>}
  </>
}
