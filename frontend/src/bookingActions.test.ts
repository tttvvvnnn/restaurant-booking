import { expect, test } from 'vitest'
import { dialTarget, revealDistance, swipeOffset, swipeResult } from './bookingActions'

test('only a left swipe reveals a closed card and a right swipe closes it', () => {
  expect(swipeResult(-32, false)).toBe(true)
  expect(swipeResult(60, false)).toBe(false)
  expect(swipeResult(31, true)).toBe(true)
  expect(swipeResult(32, true)).toBe(false)
  expect(swipeOffset(-110, false)).toBe(-revealDistance)
  expect(swipeOffset(100, true)).toBe(0)
})

test('iOS opens the dial helper using a fragment and other clients get the dial link', () => {
  expect(dialTarget('+70000000001', 'ios')).toBe('/call.html#%2B70000000001')
  expect(dialTarget('+70000000001', 'android')).toBe('tel:+70000000001')
  expect(dialTarget('javascript:alert(1)', 'ios')).toBeUndefined()
})
