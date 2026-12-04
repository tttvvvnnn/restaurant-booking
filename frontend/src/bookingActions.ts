export const revealDistance = 84

export function loadLevel(count: number) {
  if (count >= 6) return 'high'
  if (count >= 3) return 'medium'
  if (count > 0) return 'low'
  return 'none'
}

export function swipeOffset(dx: number, revealed: boolean) {
  return Math.min(0, Math.max(-revealDistance, dx - (revealed ? revealDistance : 0)))
}

export function swipeResult(dx: number, revealed: boolean) {
  return dx <= -32 || (revealed && dx < 32)
}

export function dialTarget(phone: string) {
  if (!/^\+7\d{10}$/.test(phone)) return undefined
  return 'tel:' + phone
}

export function browserDialTarget(phone: string) {
  return dialTarget(phone) ? '/call.html#' + encodeURIComponent(phone) : undefined
}

export function displayPhone(phone: string) {
  return phone.replace(/^(\+7)(\d{3})(\d{3})(\d{2})(\d{2})$/, '$1 $2 $3-$4-$5')
}
