import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { generateKeyPair, privateKeyToProtobuf } from '@libp2p/crypto/keys'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'
import { parseInvitation } from '../packages/daemon/lib/connection.js'
import { identity } from '../packages/daemon/lib/identity.js'
import { frames, MAX_FRAME, send } from '../packages/daemon/lib/protocol.js'
import { readResponses } from '../packages/daemon/lib/responses.js'

function stream(chunks) {
  return { async *[Symbol.asyncIterator]() { yield* chunks }, abort() {} }
}

async function encoded(value) {
  const chunks = []
  await send({ send(data) { chunks.push(data); return true } }, value)
  return chunks[0]
}

async function collect(reader) {
  const result = []
  for await (const frame of reader) result.push(frame)
  return result
}

test('libp2p JSON frames keep the four-byte big-endian length through fragmentation', async () => {
  const first = await encoded({ id: 'test', text: '大肥鱼' })
  const second = await encoded({ terminal: true })
  assert.equal(first.readUInt32BE(), first.length - 4)
  const chunks = [first.subarray(0, 2), first.subarray(2, 6), Buffer.concat([first.subarray(6), second])]
  assert.deepEqual(await collect(frames(stream(chunks))), [{ id: 'test', text: '大肥鱼' }, { terminal: true }])
  const huge = Buffer.alloc(4)
  huge.writeUInt32BE(MAX_FRAME + 1)
  await assert.rejects(collect(frames(stream([huge]))), /Invalid frame length/)
})

test('bound response rejects a stale generation, a mismatched error ID and missing terminal frames', async () => {
  for (const frame of [
    { id: 'test', generation: 'previous', terminal: true },
    { id: 'other', type: 'error', terminal: true },
    { id: 'test', type: 'event' },
  ]) {
    await assert.rejects(collect(readResponses(stream([await encoded(frame)]), 'test', 'current')), /Result unknown/)
  }
  const terminal = { id: 'test', terminal: true }
  assert.deepEqual(await collect(readResponses(stream([await encoded(terminal)]), 'test', 'current')), [terminal])
})

test('invitation parser requires a current WSS root and validates the pinned Peer ID', async () => {
  const peerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString()
  const invitation = { url: 'wss://central.example/', peerId, token: 'B'.repeat(43), expiresAt: Date.now() + 3000 }
  assert.equal(parseInvitation(JSON.stringify(invitation)).peerId, peerId)
  for (const override of [
    { url: 'ws://central.example/' }, { url: 'wss://central.example/private' },
    { url: 'wss://username:password@central.example/' }, { peerId: 'invalid' }, { expiresAt: Date.now() - 1000 },
  ]) assert.throws(() => parseInvitation(JSON.stringify({ ...invitation, ...override })), { name: 'InvitationError' })
})

test('concurrent identity initialization returns the same persisted Ed25519 key', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fat-fish-key-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'private.key')
  const keys = await Promise.all(Array.from({ length: 5 }, () => identity(path)))
  for (const key of keys) {
    assert.equal(key.type, 'Ed25519')
    assert.deepEqual(privateKeyToProtobuf(key), privateKeyToProtobuf(keys[0]))
  }
  assert.deepEqual(await readdir(directory), ['private.key'])
})
