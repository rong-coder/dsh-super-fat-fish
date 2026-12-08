import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DeviceTools } from '../packages/adapter/lib/tools.js'

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'fat-fish-adapter-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workspaceList = ['one', 'two'].map(id => ({ id, title: id, path: join(directory, id) }))
  for (const workspace of workspaceList) {
    await mkdir(workspace.path)
    await writeFile(join(workspace.path, 'note.txt'), workspace.id)
  }
  let reverse
  let generation = 'first'
  let reconnected
  let attempts = 0
  const catalogSyncs = []
  const state = new Map()
  const device = {
    dataDirectory: join(directory, 'state'),
    getStatus: () => ({ state: 'online', nodeId: 'node-1' }),
    connectionGeneration: () => generation,
    onConnect(fn) { reconnected = fn; return () => { reconnected = undefined } },
    attachHandler(handler) { reverse = handler; return () => { reverse = undefined } },
    async request(operation, params) {
      assert.equal(operation, 'tools.sync')
      const list = await reverse('tool.call', { method: 'tools/list', cursor: null }, new AbortController().signal)
      catalogSyncs.push({ generation, ...list })
      return { revision: params.revision, count: list.tools.length }
    },
    readState: async key => state.get(key),
    writeState: async (key, value) => { state.set(key, value) },
  }
  const agents = {
    async create({ meta, setup }) {
      const agent = { cwd: meta.cwd, presetReady: false }
      await setup(agent, agent)
      return { agent, async dispose() {} }
    },
  }
  const tools = {
    schemas: agent => agent.presetReady
      ? [{ name: 'read', parameters: { properties: { file_path: { type: 'string' } } } }]
      : [],
    executable: name => name === 'read',
    async execute({ agent, calls }) {
      attempts++
      assert.equal(calls[0].name, 'read')
      assert.equal(calls[0].type, 'tool-call')
      const { file_path: path } = JSON.parse(calls[0].arguments)
      assert.equal(path, join(agent.cwd, 'note.txt'))
      const text = await readFile(path, 'utf8')
      return { results: [{ result: { content: [{ type: 'text', text }], isError: false } }] }
    },
  }
  const mount = () => new DeviceTools(device, agents, tools, () => ({ list: () => workspaceList }), {
    agentSetup: () => ({ setup: ctx => { ctx.presetReady = true } }),
  })
  const invoke = (callId, path = 'note.txt') => reverse('tool.call', {
    method: 'tools/call', name: 'read_note', callId, arguments: { path },
  }, new AbortController().signal)
  return { mount, invoke, directory, workspaceList, catalogSyncs, count: () => attempts, reconnect() {
    generation = 'second'
    reconnected()
  } }
}

async function until(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Expected synchronization did not complete.')
}

test('synchronizes only selected native read capability and syncs the empty catalog after withdrawal', async t => {
  const f = await setup(t)
  const adapter = f.mount()
  try {
    await until(() => f.catalogSyncs.length === 1)
    assert.deepEqual(f.catalogSyncs[0].tools, [])
    await adapter.configure('two')
    await until(async () => (await adapter.status()).confirmed?.count === 1)
    assert.equal(f.catalogSyncs.at(-1).tools[0].name, 'read_note')
    f.reconnect()
    await until(() => f.catalogSyncs.at(-1).generation === 'second')
    await adapter.configure(null)
    await until(async () => (await adapter.status()).confirmed?.count === 0)
    assert.deepEqual(f.catalogSyncs.at(-1).tools, [])
    assert.equal((await f.invoke('withdrawn')).isError, true)
  } finally { await adapter.dispose() }
})

test('uses the selected workspace and deduplicates a completed call across Host restarts', async t => {
  const f = await setup(t)
  let adapter = f.mount()
  try {
    await adapter.configure('two')
    const results = await Promise.all([f.invoke('call-1'), f.invoke('call-1')])
    assert.deepEqual(results, Array(2).fill({ content: [{ type: 'text', text: 'two' }] }))
    assert.equal(f.count(), 1)
    assert.equal((await f.invoke('call-1', 'other.txt')).isError, true)
    assert.equal((await f.invoke('parent', '../one/note.txt')).isError, true)
    await symlink(f.workspaceList[0].path, join(f.workspaceList[1].path, 'elsewhere'), 'junction')
    assert.equal((await f.invoke('symlink', 'elsewhere/note.txt')).isError, true)
    await adapter.dispose()
    adapter = f.mount()
    assert.equal((await f.invoke('call-1')).content[0].text, 'two')
    assert.equal(f.count(), 1)
  } finally { await adapter.dispose() }
})

test('does not re-execute a started call with an unknown result', async t => {
  const f = await setup(t)
  const { Receipts } = await import('../packages/adapter/lib/receipts.js')
  const path = join(f.directory, 'test.sqlite')
  let receipts = new Receipts(path)
  await assert.rejects(receipts.execute('call', 'args', async () => { throw Error('transport lost') }), /transport lost/)
  await receipts.close()
  receipts = new Receipts(path)
  try {
    await assert.rejects(receipts.execute('call', 'args', async () => assert.fail()), /unknown/)
  } finally { await receipts.close() }
})
