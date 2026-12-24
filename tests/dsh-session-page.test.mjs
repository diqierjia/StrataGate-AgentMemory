import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSessionPage } from '../scripts/dsh-session-page.mjs'

const request = { address: { kind: 'session', sessionId: 'example' }, throughSeq: 13, maxMessages: 50 }

test('uses the DSH 0.4 events method when present', async () => {
  const calls = []
  const page = { records: ['0.4'] }
  assert.equal(await readSessionPage(async (...args) => { calls.push(args); return page }, request), page)
  assert.deepEqual(calls, [['session/events', { request }, { allowNotFound: true }]])
})

test('falls back to the legacy page method only when events is absent', async () => {
  const calls = []
  const page = { records: ['0.3'] }
  assert.equal(await readSessionPage(async (...args) => { calls.push(args); return calls.length === 1 ? undefined : page }, request), page)
  assert.deepEqual(calls, [['session/events', { request }, { allowNotFound: true }], ['session/page', { request }]])
})

test('does not hide a host error by trying the legacy method', async () => {
  let count = 0
  await assert.rejects(readSessionPage(async () => { count++; throw new Error('host failure') }, request), /host failure/)
  assert.equal(count, 1)
})
