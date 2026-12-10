import { useState } from 'react'
import { BookingApiError } from './bookingApi'

export function useFieldFeedback(prefix: string) {
  const [errors, setErrors] = useState<Record<string, string>>({})
  return {
    clear(field?: string) {
      setErrors(current => field
        ? Object.fromEntries(Object.entries(current).filter(([key]) => key !== field && !key.startsWith(field + '.')))
        : {})
    },
    capture(failure: unknown) {
      const fields = failure instanceof BookingApiError ? failure.fields : {}
      setErrors(fields)
      return Object.keys(fields).length > 0
    },
    props(field: string) {
      return errors[field] ? { 'aria-invalid': true, 'aria-describedby': prefix + '-' + field } : {}
    },
    render(field: string) {
      return errors[field] && <small id={prefix + '-' + field} className="field-problem" role="alert">{errors[field]}</small>
    },
  }
}
