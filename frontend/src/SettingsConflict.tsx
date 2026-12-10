import type { Settings } from './bookingApi'
import { mergeSettings, type SettingsChoices, type Side } from './settingsMerge'
import { Sheet, SheetTitle } from './components/ui/sheet'
import { Button } from './components/ui/button'

export type SettingsReview = {
  base: Settings; local: Settings; remote?: Settings; choices: SettingsChoices; loadError?: string
}

export function SettingsConflict({ review, pending, choose, confirm, close, retry }: {
  review: SettingsReview; pending: boolean; choose: (key: string, side: Side) => void
  confirm: () => void; close: () => void; retry: () => void
}) {
  const { base, local, remote, choices, loadError } = review
  const diff = remote && mergeSettings(base, local, remote, choices)
  const conflicts = diff?.changes.filter(change => change.conflict) ?? []
  const groups = [
    { title: 'Изменения другого администратора', side: 'remote', items: diff?.changes.filter(c => c.theirs && !c.conflict) },
    { title: 'Ваши изменения', side: 'local', items: diff?.changes.filter(c => c.mine && !c.theirs) },
  ] as const

  return <Sheet className="conflict-sheet stack" onClose={() => { if (!pending) close() }}>
    <SheetTitle>Настройки были изменены</SheetTitle>
    {diff ? <>
      <p>Другой администратор изменил настройки заведения. Проверьте изменения перед сохранением.</p>
      {groups.map(({ title, side, items }) => items?.length ? <section className="panel" key={title}>
        <h3>{title}</h3>
        {items.map(item => <p key={item.key}>{item.label}<br /><strong>{item.before} → {item[side]}</strong></p>)}
      </section> : null)}
      {conflicts.map(item => <fieldset key={item.key}><legend>{item.label}</legend>
        {(['remote', 'local'] as const).map(side => <label key={side} className="conflict-option">
          <input type="radio" name={item.key} disabled={pending} checked={choices[item.key] === side}
            onChange={() => choose(item.key, side)} />
          <span><strong>{item[side]}</strong>
            <small>{side === 'remote' ? 'Текущее значение в настройках' : 'Ваше изменение'}</small></span>
        </label>)}
      </fieldset>)}
      {!conflicts.length && <p className="merge-note">Обе правки можно сохранить</p>}
      <Button variant="primary" disabled={!diff.ready || pending} onClick={confirm}>Сохранить изменения</Button>
    </> : <>
      <p role="status">{loadError || 'Загружаем актуальные настройки…'}</p>
      {loadError && <Button variant="primary" disabled={pending} onClick={retry}>Повторить загрузку</Button>}
    </>}
    <Button variant="outline" disabled={pending} onClick={close}>Вернуться к редактированию</Button>
  </Sheet>
}
