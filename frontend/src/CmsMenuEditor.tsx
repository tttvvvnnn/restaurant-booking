import { CmsImagePicker } from './CmsImagePicker'
import type { BookingCall } from './bookingApi'
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, GripVertical, Plus, Search, X } from 'lucide-react'
import { Button } from './components/ui/button'
import { Sheet, SheetTitle } from './components/ui/sheet'
import './cms-menu.css'

export type MenuVariant = {
  id: string
  amountMinor: number | null
  size: string
  unit: string
  available: boolean
}

export type MenuItem = {
  id: string
  title: string
  description: string
  composition: string
  photo?: string
  visible: boolean
  available: boolean
  variants: MenuVariant[]
}

export type MenuCategory = {
  id: string
  name: string
  description: string
  visible: boolean
  items: MenuItem[]
}

type Flags = Pick<MenuItem, 'visible' | 'available'>
type Position = { category: MenuCategory; item: MenuItem }
type ItemEdit = { categoryId: string; item: MenuItem; kind: 'new' | 'edit' | 'copy' }
type CategoryEdit = { category: MenuCategory; adding: boolean }
type Status = 'visible' | 'unavailable' | 'hidden'
type DragKey = { group: string; index: number }

const categoryLimit = 50
const itemLimit = 300
const variantLimit = 24
const statusLabels = { visible: 'В наличии', unavailable: 'Стоп-лист', hidden: 'Скрыта' } as const
const priceFormat = new Intl.NumberFormat('ru-RU', { currency: 'RUB', style: 'currency', minimumFractionDigits: 0 })
const statusOf = (item: Flags): Status => !item.visible ? 'hidden' : item.available ? 'visible' : 'unavailable'

function newVariant(): MenuVariant {
  return { id: crypto.randomUUID(), amountMinor: null, size: '', unit: '', available: true }
}

function newItem(): MenuItem {
  return {
    id: crypto.randomUUID(), title: '', description: '', composition: '', variants: [newVariant()],
    visible: true, available: true,
  }
}

function moved<T>(items: T[], from: number, to: number) {
  if (from === to || from < 0 || from >= items.length || to < 0 || to >= items.length) return items
  const next = [...items]
  const [entry] = next.splice(from, 1)
  next.splice(to, 0, entry)
  return next
}

function priceInput(amount: MenuVariant['amountMinor']) {
  if (amount === null) return ''
  const whole = Math.floor(amount / 100)
  const fraction = String(amount % 100).padStart(2, '0')
  return fraction === '00' ? String(whole) : whole + ',' + fraction
}

function readPrice(input: string): MenuVariant['amountMinor'] | undefined {
  const clean = input.trim()
  if (!clean) return null
  if (!/^\d{1,9}([,.]\d{1,2})?$/.test(clean)) return undefined
  const [whole, fraction = ''] = clean.split(/[,.]/)
  return Number(whole + fraction.padEnd(2, '0'))
}

function priceText(item: MenuItem) {
  const amounts = item.variants.flatMap(variant => variant.amountMinor === null ? [] : [variant.amountMinor])
  if (!amounts.length) return 'Цена не указана'
  const first = Math.min(...amounts), last = Math.max(...amounts)
  return first === last ? priceFormat.format(first / 100)
    : priceFormat.format(first / 100) + ' – ' + priceFormat.format(last / 100)
}

function Reorder({ name, index, length, disabled, onMove, drag }: {
  name: string; index: number; length: number; disabled?: boolean
  onMove: (to: number) => void; drag?: { start: (event: DragEvent) => void; end: () => void }
}) {
  return <div className="cms-menu-reorder">
    {drag && <span className="cms-menu-grip" title="Перетащить" aria-hidden="true"
      draggable={!disabled} onDragStart={drag.start} onDragEnd={drag.end}><GripVertical size={16} /></span>}
    <Button variant="ghost" className="cms-menu-icon" disabled={disabled || index === 0}
      aria-label={'Выше: ' + name} title="Переместить выше" onClick={() => onMove(index - 1)}><ArrowUp size={15} /></Button>
    <Button variant="ghost" className="cms-menu-icon" disabled={disabled || index === length - 1}
      aria-label={'Ниже: ' + name} title="Переместить ниже" onClick={() => onMove(index + 1)}><ArrowDown size={15} /></Button>
  </div>
}

function EditSheet({ title, children, onClose, changed }: {
  title: string; children: ReactNode; onClose: () => void; changed: boolean
}) {
  const close = () => {
    if (!changed || window.confirm('Закрыть редактор и отменить неприменённые правки?')) onClose()
  }
  return <Sheet className="cms-menu-sheet cms-work" onClose={close}>
    <header className="cms-menu-sheet-heading">
      <SheetTitle asChild><h2>{title}</h2></SheetTitle>
      <Button variant="ghost" className="cms-menu-icon" aria-label="Закрыть" onClick={close}><X size={18} /></Button>
    </header>
    {children}
  </Sheet>
}

function CategoryEditor({ entry, onApply, onClose, disabled }: {
  entry: CategoryEdit; onApply: (value: MenuCategory) => void; onClose: () => void; disabled?: boolean
}) {
  const [category, setCategory] = useState(entry.category)
  const [error, setError] = useState('')
  return <EditSheet title={entry.adding ? 'Новая категория' : 'Категория'} onClose={onClose} changed={category !== entry.category}>
    <form className="cms-stack cms-menu-form" onSubmit={event => {
      event.preventDefault()
      if (!category.name.trim()) { setError('Введите название категории.'); return }
      onApply({ ...category, name: category.name.trim() })
    }}>
      <label className="cms-field">Название
        <input required maxLength={160} value={category.name} onChange={event => {
          setCategory({ ...category, name: event.target.value })
          setError('')
        }} />
      </label>
      <label className="cms-field">Описание
        <textarea maxLength={2000} value={category.description}
          onChange={event => setCategory({ ...category, description: event.target.value })} />
      </label>
      <label><input type="checkbox" checked={category.visible}
        onChange={event => setCategory({ ...category, visible: event.target.checked })} /> Показывать на сайте</label>
      {error && <p className="cms-notice" role="alert">{error}</p>}
      <div className="cms-actions">
        <Button type="submit" variant="primary" disabled={disabled}>Применить к черновику</Button>
        <Button onClick={onClose}>Отмена</Button>
      </div>
    </form>
  </EditSheet>
}

type VariantInput = MenuVariant & { price: string }

function ItemEditor({ entry, categories, photos, onApply, onClose, disabled, media }: {
  media?: { site: string; request: BookingCall }
  entry: ItemEdit; categories: MenuCategory[]; photos: string[]
  onApply: (categoryId: string, value: MenuItem) => void; onClose: () => void; disabled?: boolean
}) {
  const [item, setItem] = useState(entry.item)
  const [categoryId, setCategoryId] = useState(entry.categoryId)
  const [variants, setVariants] = useState<VariantInput[]>(entry.item.variants.map(value => ({
    ...value, price: priceInput(value.amountMinor),
  })))
  const [error, setError] = useState('')
  function updateVariant(index: number, fields: Partial<VariantInput>) {
    setVariants(current => current.map((value, i) => i === index ? { ...value, ...fields } : value))
    setError('')
  }

  return <EditSheet title={entry.kind === 'new' ? 'Новая позиция' : entry.kind === 'copy' ? 'Копия позиции' : 'Позиция меню'}
    onClose={onClose} changed={item !== entry.item || categoryId !== entry.categoryId ||
      JSON.stringify(variants) !== JSON.stringify(entry.item.variants.map(value => ({
        ...value, price: priceInput(value.amountMinor),
      })))}>
    <form className="cms-stack cms-menu-form" onSubmit={event => {
      event.preventDefault()
      if (!item.title.trim()) { setError('Введите название позиции.'); return }
      const parsed = variants.map(({ price, ...variant }) => ({ ...variant, amountMinor: readPrice(price) }))
      if (parsed.some(variant => variant.amountMinor === undefined)) {
        setError('Цена должна быть неотрицательной, с точностью до двух знаков после запятой.')
        return
      }
      onApply(categoryId, { ...item, title: item.title.trim(), variants: parsed as MenuVariant[] })
    }}>
      <label className="cms-field">Название
        <input required maxLength={160} value={item.title}
          onChange={event => { setItem({ ...item, title: event.target.value }); setError('') }} />
      </label>
      <label className="cms-field">Категория
        <select value={categoryId} onChange={event => setCategoryId(event.target.value)}>
          {categories.map(category => <option value={category.id} key={category.id}>{category.name}</option>)}
        </select>
      </label>
      <label className="cms-field">Описание
        <textarea maxLength={2000} value={item.description}
          onChange={event => setItem({ ...item, description: event.target.value })} />
      </label>
      <label className="cms-field">Состав
        <textarea maxLength={2000} value={item.composition}
          onChange={event => setItem({ ...item, composition: event.target.value })} />
      </label>
      {media && <CmsImagePicker {...media} onSelect={ids => setItem(current => ({ ...current, photo: ids[0] }))} />}
      <label className="cms-field">Фотография
        <select value={item.photo ?? ''} onChange={event => {
          const { photo: previous, ...fields } = item
          const photo = event.target.value
          if (previous !== photo) setItem(photo ? { ...fields, photo } : fields)
        }}>
          <option value="">Без фотографии</option>
          {[...new Set(item.photo ? [item.photo, ...photos] : photos)].map(photo =>
            <option key={photo} value={photo}>{photo}</option>)}
        </select>
      </label>
      <div className="cms-actions">
        <label><input type="checkbox" checked={item.visible}
          onChange={event => setItem({ ...item, visible: event.target.checked })} /> Показывать на сайте</label>
        <label><input type="checkbox" checked={!item.available}
          onChange={event => setItem({ ...item, available: !event.target.checked })} /> В стоп-листе</label>
      </div>
      <section className="cms-stack" aria-labelledby="cms-menu-variants">
        <h3 id="cms-menu-variants">Размеры и цены</h3>
        {variants.map((variant, index) => <fieldset className="cms-menu-variant" key={variant.id}>
          <legend>Вариант {index + 1}</legend>
          <div className="cms-menu-variant-fields">
            <label className="cms-field">Вес или объём
              <input maxLength={120} value={variant.size}
                onChange={event => updateVariant(index, { size: event.target.value })} />
            </label>
            <label className="cms-field">Единица
              <input maxLength={32} placeholder="г, мл, см" value={variant.unit}
                onChange={event => updateVariant(index, { unit: event.target.value })} />
            </label>
            <label className="cms-field">Цена, ₽
              <input inputMode="decimal" maxLength={15} value={variant.price}
                onChange={event => updateVariant(index, { price: event.target.value })} />
            </label>
          </div>
          <div className="cms-menu-variant-actions">
            <label><input type="checkbox" checked={variant.available}
              onChange={event => updateVariant(index, { available: event.target.checked })} /> В наличии</label>
            <div className="cms-actions">
              <Reorder name={'вариант ' + (index + 1)} index={index} length={variants.length}
                onMove={to => setVariants(moved(variants, index, to))} />
              <Button variant="ghost" className="cms-menu-icon" title="Удалить вариант"
                aria-label={'Удалить вариант ' + (index + 1)} disabled={variants.length === 1}
                onClick={() => setVariants(variants.filter((_, n) => n !== index))}><X size={16} /></Button>
            </div>
          </div>
        </fieldset>)}
        <Button className="justify-self-start" disabled={variants.length >= variantLimit}
          onClick={() => setVariants([...variants, { ...newVariant(), price: '' }])}>
          <Plus size={16} />Добавить вариант
        </Button>
      </section>
      {error && <p className="cms-notice" role="alert">{error}</p>}
      <div className="cms-actions">
        <Button type="submit" variant="primary" disabled={disabled}>Применить к черновику</Button>
        <Button onClick={onClose}>Отмена</Button>
      </div>
    </form>
  </EditSheet>
}

function QuickPrice({ item, onChange, onClose, disabled }: {
  item: MenuItem; onChange: (variant: MenuVariant) => void; onClose: () => void; disabled?: boolean
}) {
  const [price, setPrice] = useState(priceInput(item.variants[0].amountMinor))
  const [error, setError] = useState(false)
  return <EditSheet title={'Цена · ' + item.title} onClose={onClose} changed={price !== priceInput(item.variants[0].amountMinor)}>
    <form className="cms-stack cms-menu-form" onSubmit={event => {
      event.preventDefault()
      const amountMinor = readPrice(price)
      if (amountMinor === undefined) { setError(true); return }
      onChange({ ...item.variants[0], amountMinor })
    }}>
      <label className="cms-field">Цена, ₽
        <input inputMode="decimal" maxLength={15} value={price}
          onChange={event => { setPrice(event.target.value); setError(false) }} />
      </label>
      {error && <p className="cms-notice" role="alert">Укажите неотрицательную цену с точностью до копейки.</p>}
      <div className="cms-actions">
        <Button type="submit" variant="primary" disabled={disabled}>Применить к черновику</Button>
        <Button onClick={onClose}>Отмена</Button>
      </div>
    </form>
  </EditSheet>
}

export function CmsMenuEditor({ value, photos, onChange, disabled, onEditingChange, media }: {
  value: MenuCategory[]; photos: string[]; onChange: (value: MenuCategory[]) => void; disabled?: boolean
  onEditingChange?: (editing: boolean) => void
  media?: { site: string; request: BookingCall }
}) {
  const [active, setActive] = useState('')
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<Status | ''>('')
  const [selection, setSelection] = useState<string[]>([])
  const [bulkTarget, setBulkTarget] = useState('')
  const [editingCategory, setEditingCategory] = useState<CategoryEdit>()
  const [editingItem, setEditingItem] = useState<ItemEdit>()
  const [pricing, setPricing] = useState<Position>()
  const editing = Boolean(editingCategory || editingItem || pricing)
  useEffect(() => {
    onEditingChange?.(editing)
    return () => onEditingChange?.(false)
  }, [editing, onEditingChange])
  const drag = useRef<DragKey | null>(null)
  const all = value.flatMap(category => category.items.map(item => ({ category, item })))
  const selectedIds = selection.filter(id => all.some(({ item }) => item.id === id))
  const query = search.trim().toLocaleLowerCase('ru')
  const visible = all.filter(({ category, item }) => (!active || active === category.id)
    && (!query || item.title.toLocaleLowerCase('ru').includes(query)) && (!status || status === statusOf(item)))
  const atLimit = all.length >= itemLimit

  function updateItems(categoryId: string, items: MenuItem[]) {
    onChange(value.map(category => category.id === categoryId ? { ...category, items } : category))
  }

  function applyFlags(ids: string[], flags: Partial<Flags>) {
    onChange(value.map(category => ({
      ...category, items: category.items.map(item => ids.includes(item.id) ? { ...item, ...flags } : item),
    })))
  }

  function saveItem(categoryId: string, item: MenuItem) {
    onChange(value.map(category => {
      const current = category.items.find(entry => entry.id === item.id)
      if (categoryId === category.id) return {
        ...category, items: current ? category.items.map(entry => entry.id === item.id ? item : entry)
          : [...category.items, item],
      }
      return current ? { ...category, items: category.items.filter(entry => entry.id !== item.id) } : category
    }))
    if (active && active !== categoryId) setActive(categoryId)
    setEditingItem(undefined)
  }

  function startDrag(group: string, index: number, event: DragEvent) {
    drag.current = { group, index }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', group)
  }

  function dropHandlers(group: string, to: number, onMove: (from: number, to: number) => void) {
    return {
      onDragOver: (event: DragEvent) => {
        if (!disabled && drag.current?.group === group) event.preventDefault()
      },
      onDrop: (event: DragEvent) => {
        if (disabled || drag.current?.group !== group) return
        event.preventDefault()
        onMove(drag.current.index, to)
        drag.current = null
      },
    }
  }

  function dragHandle(group: string, index: number) {
    return {
      start: (event: DragEvent) => startDrag(group, index, event),
      end: () => { drag.current = null },
    }
  }

  const reorderCategories = (from: number, to: number) => onChange(moved(value, from, to))

  return <div className="cms-menu-layout">
    <aside className="desk-card cms-menu-categories" aria-label="Категории меню">
      <div className="cms-menu-heading"><h2>Категории</h2>
        <Button variant="ghost" className="cms-menu-icon" title="Создать категорию" aria-label="Создать категорию"
          disabled={disabled || value.length >= categoryLimit} onClick={() => setEditingCategory({
            category: { id: crypto.randomUUID(), name: '', description: '', visible: true, items: [] }, adding: true,
          })}><Plus size={18} /></Button>
      </div>
      <button type="button" className="cms-page-row" aria-pressed={!active} onClick={() => setActive('')}>
        Все позиции <small>{all.length}</small>
      </button>
      {value.map((category, index) => <div key={category.id} className="cms-menu-category"
        {...dropHandlers('categories', index, reorderCategories)}>
        <button type="button" className="cms-page-row" aria-pressed={active === category.id}
          onClick={() => setActive(category.id)}>
          <span>{category.name}{!category.visible && <small> · Скрыта</small>}</span>
          <small>{category.items.length}</small>
        </button>
        <div className="cms-menu-category-actions">
          <Button variant="ghost" disabled={disabled} onClick={() => setEditingCategory({ category, adding: false })}>
            Изменить
          </Button>
          <Reorder name={category.name} index={index} length={value.length} disabled={disabled}
            onMove={to => reorderCategories(index, to)} drag={dragHandle('categories', index)} />
        </div>
        {!category.items.length && <Button variant="ghost" disabled={disabled} onClick={() => {
          if (!window.confirm('Удалить пустую категорию «' + category.name + '»?')) return
          if (active === category.id) setActive('')
          onChange(value.filter(entry => entry.id !== category.id))
        }}>Удалить пустую категорию</Button>}
      </div>)}
    </aside>

    <section className="desk-card cms-menu-list" aria-label="Позиции меню">
      <div className="cms-menu-heading">
        <h2>Позиции</h2>
        <Button variant="primary" disabled={disabled || atLimit || !value.length}
          onClick={() => setEditingItem({ categoryId: active || value[0].id, item: newItem(), kind: 'new' })}>
          <Plus size={16} />Новая позиция
        </Button>
      </div>
      <div className="cms-menu-filters">
        <label className="cms-field">Поиск по названию
          <span className="cms-menu-search"><Search size={16} aria-hidden="true" />
            <input type="search" value={search} onChange={event => setSearch(event.target.value)} />
          </span>
        </label>
        <label className="cms-field">Статус
          <select value={status} onChange={event => setStatus(event.target.value as Status | '')}>
            <option value="">Все статусы</option>
            {Object.entries(statusLabels).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
          </select>
        </label>
      </div>
      {!!selectedIds.length && <div className="cms-menu-bulk">
        <div className="cms-menu-heading"><strong role="status">Выбрано: {selectedIds.length}</strong>
          <Button variant="ghost" onClick={() => setSelection([])}>Снять выделение</Button>
        </div>
        <div className="cms-actions">
          <Button disabled={disabled} onClick={() => applyFlags(selectedIds, { visible: false })}>Скрыть</Button>
          <Button disabled={disabled} onClick={() => applyFlags(selectedIds, { visible: true })}>Показать</Button>
          <Button disabled={disabled} onClick={() => applyFlags(selectedIds, { available: false })}>В стоп-лист</Button>
          <Button disabled={disabled} onClick={() => applyFlags(selectedIds, { available: true })}>В наличии</Button>
        </div>
        <div className="cms-actions">
          <select aria-label="Категория для перемещения" value={bulkTarget}
            onChange={event => setBulkTarget(event.target.value)}>
            <option value="">В категорию…</option>
            {value.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
          </select>
          <Button disabled={disabled || !value.some(category => category.id === bulkTarget)} onClick={() => {
            const moving = all.filter(({ item, category }) => category.id !== bulkTarget && selectedIds.includes(item.id))
            const ids = new Set(moving.map(({ item }) => item.id))
            onChange(value.map(category => ({
              ...category,
              items: category.id === bulkTarget ? [...category.items, ...moving.map(({ item }) => item)]
                : category.items.filter(item => !ids.has(item.id)),
            })))
            setActive(bulkTarget)
            setSelection([])
            setBulkTarget('')
          }}>Переместить</Button>
        </div>
      </div>}

      {!visible.length && <p className="cms-menu-empty">
        {!value.length ? 'Создайте категорию, чтобы добавить позиции.' : query || status
          ? 'По вашим фильтрам ничего не найдено.' : 'Здесь пока нет позиций.'}
      </p>}
      <div className="cms-menu-rows">
        {visible.map(({ category, item }) => {
          const index = category.items.indexOf(item)
          const statusKey = statusOf(item)
          const reorder = (from: number, to: number) => updateItems(category.id, moved(category.items, from, to))
          const sizes = item.variants.map(({ size, unit }) => [size, unit].filter(Boolean).join(' ')).filter(Boolean)
          const open = () => setEditingItem({ categoryId: category.id, item, kind: 'edit' })
          return <article className="cms-menu-row" key={item.id} {...dropHandlers('items:' + category.id, index, reorder)}>
            <label className="cms-menu-pick"><input type="checkbox" checked={selectedIds.includes(item.id)}
              aria-label={'Выбрать: ' + item.title} onChange={event => setSelection(event.target.checked
                ? [...selectedIds, item.id] : selectedIds.filter(id => id !== item.id))} /></label>
            <div className="cms-menu-row-main">
              <button type="button" className="cms-menu-title" onClick={open} disabled={disabled}>{item.title}</button>
              <small>{[!active ? category.name : '', ...sizes].filter(Boolean).join(' · ')}</small>
            </div>
            <div className="cms-menu-row-price">
              <button type="button" className="cms-menu-price" disabled={disabled} aria-label={'Изменить цену: ' + item.title}
                onClick={() => item.variants.length === 1 ? setPricing({ category, item }) : open()}>{priceText(item)}</button>
              <span className={'cms-menu-status cms-menu-status-' + statusKey}>{statusLabels[statusKey]}</span>
            </div>
            <div className="cms-menu-row-actions">
              <Reorder name={item.title} index={index} length={category.items.length} disabled={disabled}
                onMove={to => reorder(index, to)} drag={dragHandle('items:' + category.id, index)} />
              <label className="cms-menu-quick"><span className="sr-only">Действия: {item.title}</span>
                <select value="" disabled={disabled} onChange={event => {
                  switch (event.target.value) {
                    case 'edit': open(); break
                    case 'visible': applyFlags([item.id], { visible: !item.visible }); break
                    case 'available': applyFlags([item.id], { available: !item.available }); break
                    case 'copy': setEditingItem({ categoryId: category.id, kind: 'copy', item: {
                      ...item, id: crypto.randomUUID(), title: item.title.slice(0, 152) + ' (копия)',
                      variants: item.variants.map(variant => ({ ...variant, id: crypto.randomUUID() })),
                    } }); break
                    case 'remove':
                      if (window.confirm('Удалить позицию «' + item.title + '» из черновика?')) {
                        updateItems(category.id, category.items.filter(entry => entry.id !== item.id))
                      }
                  }
                }}>
                  <option value="" disabled>Действия</option>
                  <option value="edit">Изменить или переместить</option>
                  <option value="copy" disabled={atLimit}>Дублировать</option>
                  <option value="visible">{item.visible ? 'Скрыть' : 'Показать'}</option>
                  <option value="available">{item.available ? 'В стоп-лист' : 'В наличии'}</option>
                  <option value="remove">Удалить…</option>
                </select>
              </label>
            </div>
          </article>
        })}
      </div>
    </section>

    {editingCategory && <CategoryEditor entry={editingCategory} disabled={disabled}
      onClose={() => setEditingCategory(undefined)} onApply={category => {
        onChange(editingCategory.adding ? [...value, category]
          : value.map(entry => entry.id === category.id ? { ...category, items: entry.items } : entry))
        setActive(category.id)
        setEditingCategory(undefined)
      }} />}
    {editingItem && <ItemEditor media={media} entry={editingItem} categories={value} photos={photos} disabled={disabled}
      onClose={() => setEditingItem(undefined)} onApply={saveItem} />}
    {pricing && <QuickPrice item={pricing.item} disabled={disabled} onClose={() => setPricing(undefined)}
      onChange={variant => {
        const category = value.find(entry => entry.id === pricing.category.id)
        if (category) updateItems(category.id, category.items.map(item => item.id === pricing.item.id
          ? { ...item, variants: [variant] } : item))
        setPricing(undefined)
      }} />}
  </div>
}
