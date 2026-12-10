import type { Booking, Fields } from './bookingApi'
import { display, labels, mergeFields, type Choices, type Field } from './bookingMerge'
import { Sheet, SheetTitle } from './components/ui/sheet'
import { Button } from './components/ui/button'

export type Review = {
  base: Booking; local: Fields; remote?: Booking; choices: Choices
  automaticName: boolean; loadError?: string; deleted?: boolean; replay?: boolean
}

export function BookingConflict({ review, pending, choose, confirm, close, retry, leave }: {
  review: Review; pending: boolean; choose: (key: Field, value: 'local' | 'remote') => void
  confirm: () => void; close: () => void; retry: () => void; leave: () => void
}) {
  const { base, local, remote, choices, deleted } = review
  const diff = remote && mergeFields(base, local, remote, choices, review.automaticName)
  const conflicts = diff?.changes.filter(c => c.conflict) ?? []
  const onlyCount = conflicts.length === 1 && conflicts[0].key === 'count' && diff?.changes.length === 1
  const groups = [
    { title: 'Изменения другого сотрудника', items: diff?.changes.filter(c => c.theirs && !c.conflict), source: remote },
    { title: 'Ваши изменения', items: diff?.changes.filter(c => c.mine && !c.theirs), source: local },
  ]
  return <Sheet className="conflict-sheet stack" onClose={() => { if (!pending) (deleted ? leave : close)() }}>
    <SheetTitle>{deleted ? 'Бронь удалена' : 'Бронь была изменена'}</SheetTitle>
    {deleted ? <><p>Другой сотрудник удалил эту бронь. Сохранить изменения невозможно.</p>
      <Button variant="primary" onClick={leave}>К списку бронирований</Button></>
    : <>
      {remote && diff ? <>
        <p>{conflicts.some(c => c.key === 'contact')
          ? 'Другой сотрудник изменил контактные данные брони. Выберите, какие телефон и имя сохранить.'
          : onlyCount ? 'Другой сотрудник тоже изменил количество гостей. Выберите, какое значение сохранить.'
          : 'Другой сотрудник изменил эту бронь, пока вы её редактировали. Проверьте изменения перед сохранением.'}</p>
        {groups.map(({ title, items, source }) => source && items?.length ? <section className="panel" key={title}>
          <h3>{title}</h3>{items.map(c => <p key={c.key}>{labels[c.key]}<br /><strong>
            {c.theirs && (display(base, c.key) || '—') + ' → '}{display(source, c.key) || '—'}</strong></p>)}
        </section> : null)}
        {conflicts.map(({ key }) => <fieldset key={key}><legend>{labels[key]}</legend>
          {(['remote', 'local'] as const).map(side => {
            const source = side === 'remote' ? remote : local
            const value = display(source, key)
            const unit = key === 'count' ? new Intl.PluralRules('ru').select(source.count) : ''
            return <label key={side} className="conflict-option"><input type="radio" name={key}
              disabled={pending} checked={choices[key] === side} onChange={() => choose(key, side)} />
              <span><strong>{value || '—'}{unit && (unit === 'one' ? ' гость' : unit === 'few' ? ' гостя' : ' гостей')}</strong>
              <small>{side === 'remote' ? 'Текущее значение в брони' : 'Ваше изменение'}</small></span></label>
          })}</fieldset>)}
        {!conflicts.length && <p className="merge-note">Обе правки можно сохранить</p>}
        <Button variant="primary" disabled={!diff.ready || pending} onClick={confirm}>Сохранить изменения</Button>
      </> : <><p role="status">{review.loadError || 'Загружаем актуальную бронь…'}</p>
        {review.loadError && <Button variant="primary" disabled={pending} onClick={retry}>Повторить загрузку</Button>}</>}
      <Button variant="outline" disabled={pending} onClick={close}>Вернуться к редактированию</Button>
    </>}
  </Sheet>
}
