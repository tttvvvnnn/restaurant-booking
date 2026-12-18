import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBookingSender } from './shared/request.mjs'

const fields = {
  date: '2031-02-01', time: '18:30', count: 4, name: 'Тестовый гость',
  phone: '+70000000042', comment: '', venue_id: 'never-forwarded',
}

test('rejects absolute, scheme-relative and misleading endpoint paths', () => {
  for (const endpoint of ['', 'https://example.test/api/x', '//example.test/api/x', '/api/../x']) {
    assert.throws(() => createBookingSender({ endpoint }), TypeError)
  }
})

test('retries preserve a receipt ID; changed data gets a new ID', async () => {
  const sent = []
  let ids = 0
  const send = createBookingSender({
    endpoint: '/api/booking-request', makeId: () => 'test-' + ++ids,
    async fetcher(endpoint, opts) {
      assert.equal(endpoint, '/api/booking-request')
      assert.equal(opts.credentials, 'omit')
      assert.equal(opts.mode, 'same-origin')
      assert.equal(opts.redirect, 'error')
      const body = JSON.parse(opts.body)
      assert.equal('venue_id' in body, false)
      sent.push(body)
      if (sent.length === 1) throw new Error('lost response')
      return { ok: true, json: async () => ({ id: body.id }) }
    },
  })
  await assert.rejects(() => send(fields))
  assert.deepEqual(await send(fields), { accepted: true })
  assert.equal(sent[0].id, sent[1].id)
  assert.deepEqual(await send({ ...fields, count: 5 }), { accepted: true })
  assert.notEqual(sent[2].id, sent[1].id)
})

test('HTTP errors and mismatched receipts are never a success', async () => {
  let tries = 0
  const send = createBookingSender({
    endpoint: '/api/booking-request', makeId: () => 'original-id',
    async fetcher() {
      if (++tries === 1) return { ok: false, status: 409 }
      return { ok: true, json: async () => ({ id: 'mismatched-id' }) }
    },
  })
  assert.deepEqual(await send(fields), { accepted: false, status: 409 })
  await assert.rejects(() => send(fields), /Unconfirmed receipt/)
})
