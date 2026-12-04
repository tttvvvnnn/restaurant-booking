import { expect, test } from 'vitest'
import { browserDialTarget, dialTarget, loadLevel, revealDistance, swipeOffset, swipeResult } from './bookingActions'

test('calendar booking totals map to the tiers shown in the legend', () => {
  expect([0, 1, 2, 3, 5, 6, 12].map(loadLevel)).toEqual([
    'none', 'low', 'low', 'medium', 'medium', 'high', 'high',
  ])
})

test('only a left swipe reveals a closed card and a right swipe closes it', () => {
  expect(swipeResult(-32, false)).toBe(true)
  expect(swipeResult(60, false)).toBe(false)
  expect(swipeResult(31, true)).toBe(true)
  expect(swipeResult(32, true)).toBe(false)
  expect(swipeOffset(-110, false)).toBe(-revealDistance)
  expect(swipeOffset(100, true)).toBe(0)
})

test('direct calls use tel and the optional browser helper keeps the number in a fragment', () => {
  expect(browserDialTarget('+70000000001')).toBe('/call.html#%2B70000000001')
  expect(dialTarget('+70000000001')).toBe('tel:+70000000001')
  expect(dialTarget('javascript:alert(1)')).toBeUndefined()
})
