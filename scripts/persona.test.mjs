import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const draftKey = id => 'persona-' + createHash('sha256').update(id).digest('hex')
import { test } from 'node:test'
import { createHandler } from '../packages/frontend/lib/index.js'
import { decodeEvents } from '../packages/frontend/lib/persona.js'

function fixture() {
  const operations = []
  const stored = new Map()
  const device = {
    getStatus: () => ({ state: 'online', nodeId: 'node-1' }),
    async request(operation, params, requestId) {
      operations.push({ operation, params, requestId })
      if (operation === 'persona.turn.start') {
        assert.equal(typeof stored.get(draftKey(requestId)), 'string')
        if (operations.filter(item => item.operation === operation).length === 1) throw new Error('Connection dropped')
        return { turnId: 'turn-1', status: 'queued' }
      }
      return { accepted: true }
    },
    async *requestFrames(operation, params) {
      operations.push({ operation, params })
      yield { type: 'event', data: 'data: {"delta":"hello"}\r\n\r\n' }
      if (params.turnId === 'turn-1') {
        yield { type: 'event', data: 'data: {"turnId":"turn-1","status":"completed","answer":"hello"}\n\n' }
      }
      yield { terminal: true }
    },
    readState: async key => stored.get(key),
    writeState: async (key, value) => { stored.set(key, value) },
    removeState: async key => { stored.delete(key) },
  }
  const handler = createHandler(device)
  const call = input => handler(new Request('http://localhost/api/super-fat-fish/action', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  }))
  return { call, operations, stored }
}

test('retries an unacknowledged Persona message using the persisted request ID and original text', async () => {
  const { call, operations, stored } = fixture()
  const message = { action: 'send', requestId: 'retry-1', sessionId: 'main', text: 'hello' }
  assert.equal((await call(message)).status, 502)
  assert.ok(stored.has(draftKey('retry-1')))
  assert.equal((await call({ ...message, text: 'changed' })).status, 409)
  assert.deepEqual(await (await call(message)).json(), { turnId: 'turn-1', status: 'queued' })
  assert.deepEqual(operations, Array(2).fill({
    operation: 'persona.turn.start', params: { sessionId: 'main', text: 'hello' }, requestId: 'retry-1',
  }))
  assert.equal(stored.size, 0)
})

test('maps Persona management calls to the scoped Central operations', async () => {
  const { call, operations } = fixture()
  for (const input of [
    { action: 'session' }, { action: 'history', after: 31, limit: 100 }, { action: 'turn', turnId: 'turn-1' },
    { action: 'decide', callId: 'call-1', decision: 'deny' }, { action: 'stop', turnId: 'turn-1' },
  ]) assert.equal((await call(input)).status, 200)
  assert.equal((await call({ action: 'decide', callId: 'call-1', decision: 'always-approve' })).status, 400)
  assert.deepEqual(operations.map(({ operation, params }) => [operation, params]), [
    ['persona.session.get', {}], ['persona.history.get', { after: 31, limit: 100 }],
    ['persona.turn.get', { turnId: 'turn-1' }], ['persona.approval.decide', { callId: 'call-1', decision: 'deny' }],
    ['persona.turn.abort', { turnId: 'turn-1' }],
  ])
})

test('distinguishes transport completion from Persona completion and decodes SSE comments', async () => {
  const { call } = fixture()
  const closed = await (await call({ action: 'events', turnId: 'turn-1' })).text()
  assert.deepEqual(closed.trim().split('\n').map(JSON.parse), [
    { delta: 'hello' }, { turnId: 'turn-1', status: 'completed', answer: 'hello' },
  ])
  const interrupted = await (await call({ action: 'events', turnId: 'turn-2' })).text()
  assert.deepEqual(interrupted.trim().split('\n').map(JSON.parse), [{ delta: 'hello' }, { disconnected: true }])
  assert.deepEqual([...decodeEvents(': heartbeat\r\n\r\ndata: {"delta":\r\ndata: "two lines"}\r\n\r\n')],
    [{ delta: 'two lines' }])
})
