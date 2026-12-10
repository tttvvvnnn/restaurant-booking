import type { Fields } from './bookingApi'
import type { Review } from './BookingConflict'
import { displayPhone } from './bookingActions'
import { Sheet, SheetTitle } from './components/ui/sheet'
import { Button } from './components/ui/button'

function BookingSnapshot({ title, booking }: { title: string; booking: Fields }) {
  const date = new Date(booking.date + 'T12:00:00Z').toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).replace(/ г\.$/, '')
  const group = new Intl.PluralRules('ru').select(booking.count)
  const guests = group === 'one' ? 'гость' : group === 'few' ? 'гостя' : 'гостей'
  return <section className="panel">
    <h3>{title}</h3>
    <p><strong>{date} · {booking.time.slice(0, 5)}</strong><br />
      {booking.name} · {booking.count} {guests}<br />
      {displayPhone(booking.phone)}
      {booking.comment && <><br />{booking.comment}</>}</p>
  </section>
}

export function BookingCreationConflict({ review, pending, open, close, retry }: {
  review: Review; pending: boolean; open: () => void; close: () => void; retry: () => void
}) {
  return <Sheet className="conflict-sheet stack" onClose={() => { if (!pending) close() }}>
    <SheetTitle>Бронь уже создана</SheetTitle>
    {review.deleted ? <p>Другой сотрудник удалил эту бронь. Сохранить изменения невозможно.</p>
      : review.remote ? <>
        <p>Предыдущий запрос был успешно сохранён, но данные в форме отличаются от первоначальных.</p>
        <BookingSnapshot title="Сохранённая бронь" booking={review.remote} />
        <BookingSnapshot title="Ваш черновик" booking={review.local} />
        <Button variant="primary" disabled={pending} onClick={open}>Открыть существующую бронь</Button>
      </> : <>
        <p role="status">{review.loadError || 'Загружаем сохранённую бронь…'}</p>
        {review.loadError && <Button variant="primary" disabled={pending} onClick={retry}>Повторить загрузку</Button>}
      </>}
    <Button variant="outline" disabled={pending} onClick={close}>Вернуться к редактированию</Button>
  </Sheet>
}
