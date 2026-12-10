// Match phone_number in backend/app/booking.py.
export function normalizeBookingPhone(value: string) {
  let digits = value.replace(/[^0-9]/g, '')
  if (digits.length === 10) digits = '7' + digits
  if (digits.length === 11 && digits.startsWith('8')) digits = '7' + digits.slice(1)
  return /^7[0-9]{10}$/.test(digits) ? '+' + digits : undefined
}
