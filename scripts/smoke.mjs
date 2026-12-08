import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

const profile = await mkdtemp(join(tmpdir(), 'fat-fish-bundles-'))
const ctx = new Context()
let route
try {
  ctx.provide('profileContext', { dir: profile })
  ctx.provide('agents', {})
  ctx.provide('tools', {})
  ctx.provide('connection', {
    fetch: { register(registration) {
      route = registration
      return async () => { route = undefined }
    } },
  })

  for (const name of ['daemon', 'adapter', 'frontend']) {
    const mod = await import(`../packages/${name}/lib/index.js`)
    assert.equal(typeof mod.name, 'string')
    assert.equal(typeof mod.apply, 'function')
    await ctx.plugin(mod)
  }

  assert.equal(route?.path, '/api/super-fat-fish/action')
  const response = await route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"status"}',
  }))
  assert.equal(response.status, 200)
  const status = await response.json()
  assert.ok(['unpaired', 'connecting'].includes(status.state))
  assert.equal(status.toolsAvailable, true)
} finally {
  await ctx.fiber.dispose()
  await rm(profile, { recursive: true, force: true })
}

const registrations = []
globalThis.window = {
  __ModuleLoader__: { load(registration) { registrations.push(registration) } },
}
await import('../packages/frontend/lib/client.js')
const registration = registrations[0]
assert.equal(registration?.id, 'dsh-super-fat-fish-frontend')
const client = registration.factory(() => { throw new Error('Browser dependencies load at activation.') })
assert.equal(typeof client.name, 'string')
assert.equal(typeof client.apply, 'function')
console.log('smoke: device, adapter, Host action and browser bundle loaded')
