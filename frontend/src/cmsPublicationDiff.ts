export const sectionNames: Record<string, string> = {
  hero: 'Первый экран', about: 'О заведении', feature: 'Особенности', structure: 'Структура',
  contacts: 'Контакты и часы работы', menu: 'Тексты страницы кухни', drinks: 'Тексты карты напитков',
  menuCatalog: 'Меню кухни', drinksCatalog: 'Карта напитков',
  promos: 'Акции', events: 'Мероприятия', gallery: 'Галерея',
}

const fieldNames: Record<string, string> = {
  name: 'Название', kind: 'Подзаголовок', intro: 'Вступление', heroAlt: 'Подпись фото первого экрана',
  story: 'Заголовок', text: 'Текст', aboutAlt: 'Подпись фото', feature: 'Заголовок особенностей',
  detail: 'Описание', address: 'Адрес', phone: 'Телефон', email: 'Почта', vk: 'ВКонтакте',
  mapUrl: 'Маршрут', hours: 'Часы работы', order: 'Порядок разделов', about: 'О заведении',
  kitchen: 'Кухня и напитки', promos: 'Акции', events: 'Мероприятия', gallery: 'Галерея',
  reserve: 'Бронирование', contacts: 'Контакты', menu: 'Кухня', drinks: 'Напитки',
  menuTitle: 'Заголовок кухни', menuNote: 'Примечание к кухне', card: 'Заголовок напитков',
  drinksNote: 'Примечание к напиткам', description: 'Описание', composition: 'Состав',
  title: 'Название', visible: 'Видимость', available: 'Наличие', photo: 'Фотография',
  size: 'Размер', unit: 'Единица', amountMinor: 'Цена',
}

type Block = Record<string, unknown>
export type SectionChange = { section: string; before: Block; after: Block }
type Line = { label: string; before?: string; after?: string }
const records = (value: unknown) => Array.isArray(value) ? value as Block[] : []
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Block : {}
const money = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' })

function readable(key: string, value: unknown): string {
  if (value === undefined || value === null || value === '') return '—'
  if (key === 'photo') return 'Выбрана'
  if (key === 'amountMinor' && typeof value === 'number') return money.format(value / 100)
  if (typeof value === 'boolean') return key === 'available' ? value ? 'В наличии' : 'В стоп-листе'
    : value ? 'Отображается' : 'Скрыто'
  if (Array.isArray(value)) return value.map(entry => key === 'order' ? fieldNames[String(entry)] ?? 'Раздел' : String(entry)).join(' → ')
  return typeof value === 'string' || typeof value === 'number' ? String(value) : 'Изменено'
}

function fields(left: Block, right: Block, keys: string[], label = ''): Line[] {
  return keys.filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key])).map(key => ({
    label: label + (fieldNames[key] ?? 'Поле раздела'),
    before: readable(key, left[key]), after: readable(key, right[key]),
  }))
}

function changesById(left: Block[], right: Block[], title: (row: Block) => string, compare: (a: Block, b: Block, name: string) => Line[]) {
  const prior = new Map(left.map(row => [row.id, row]))
  const next = new Map(right.map(row => [row.id, row]))
  return [...right.flatMap(row => {
    const name = title(row)
    const previous = prior.get(row.id)
    return previous ? compare(previous, row, name) : [{ label: name, after: 'Добавлено' }]
  }), ...left.filter(row => !next.has(row.id)).map(row => ({ label: title(row), before: 'Удалено' }))]
}

function order(left: Block[], right: Block[], label: string): Line[] {
  const leftIds = new Set(left.map(row => row.id))
  const rightIds = new Set(right.map(row => row.id))
  const sharedBefore = left.filter(row => rightIds.has(row.id)).map(row => row.id)
  const sharedAfter = right.filter(row => leftIds.has(row.id)).map(row => row.id)
  return JSON.stringify(sharedBefore) === JSON.stringify(sharedAfter) ? [] : [{ label, after: 'Порядок изменён' }]
}

export function publicationLines({ section, before, after }: SectionChange): Line[] {
  const a = record(before)
  const b = record(after)
  if (section !== 'menuCatalog' && section !== 'drinksCatalog') {
    return fields(a, b, [...new Set([...Object.keys(a), ...Object.keys(b)])])
  }

  const oldGroups = records(a.categories)
  const newGroups = records(b.categories)
  return [
    ...order(oldGroups, newGroups, 'Категории'),
    ...changesById(oldGroups, newGroups, row => String(row.name), (oldGroup, newGroup, groupName) => {
      const oldItems = records(oldGroup.items)
      const newItems = records(newGroup.items)
      return [
        ...fields(oldGroup, newGroup, ['name', 'description', 'visible'], groupName + ' · '),
        ...order(oldItems, newItems, groupName + ' · Позиции'),
        ...changesById(oldItems, newItems, row => String(row.title), (oldItem, newItem, name) => {
          const oldVariants = records(oldItem.variants)
          const newVariants = records(newItem.variants)
          return [
            ...fields(oldItem, newItem, ['title', 'description', 'composition', 'visible', 'available', 'photo'], name + ' · '),
            ...order(oldVariants, newVariants, name + ' · Варианты'),
            ...changesById(oldVariants, newVariants, row => name + ' · ' + [row.size, row.unit].filter(Boolean).join(' '),
              (oldVariant, newVariant, variantName) => fields(oldVariant, newVariant,
                ['size', 'unit', 'amountMinor', 'available'], (variantName.trim().endsWith('·') ? name : variantName) + ' · ')),
          ]
        }),
      ]
    }),
  ]
}
