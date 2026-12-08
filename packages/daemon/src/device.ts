import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { centralAddress, DeviceClient, parseInvitation, RpcError } from './connection.js'
import type { CentralAddress, Invitation } from './connection.js'
import type { Device, DeviceHandler, DeviceStatus } from './service.js'
import { identity } from './identity.js'
import { id, object } from './protocol.js'
import { loadJson, saveJson } from './storage.js'

interface Binding extends CentralAddress {
  nodeId: string
  label?: string
}

export class DeviceService implements Device {
  private readonly lifetime = new AbortController()
  private client: DeviceClient | undefined
  private binding: Binding | undefined
  private handler: DeviceHandler | undefined
  private heartbeat: NodeJS.Timeout | undefined
  private pending: Promise<unknown> | undefined
  private error: string | undefined
  private readonly listeners = new Set<() => void>()

  constructor(readonly dataDirectory: string, private readonly invitationFile?: string) {}

  getStatus(): DeviceStatus {
    return {
      state: this.client?.current ? 'online' : this.pending ? 'connecting'
        : this.binding || this.error ? 'offline' : 'unpaired',
      nodeId: this.binding?.nodeId,
      label: this.binding?.label,
      error: this.error,
    }
  }

  connectionGeneration(): string | undefined {
    return this.client?.current?.generation
  }

  onConnect(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  start(): void {
    this.run(async () => {
      const saved = await loadJson(join(this.dataDirectory, 'device.json'))
      if (saved !== undefined) {
        const value = object(saved)
        this.binding = {
          ...centralAddress(value), nodeId: id(value.nodeId),
          label: typeof value.label === 'string' ? value.label : undefined,
        }
        await this.connect(this.binding)
      } else if (this.invitationFile) {
        const invitation = await readFile(this.invitationFile, 'utf8')
        await this.pairWith(parseInvitation(invitation))
      }
    }).catch(() => {})
    this.heartbeat = setInterval(() => {
      if (this.pending || !this.binding) return
      this.run(async () => {
        if (!this.client?.current) {
          await this.connect(this.binding!)
          return
        }
        try {
          await this.client.heartbeat(this.lifetime.signal)
        } catch (error) {
          await this.disconnect()
          throw error
        }
      }).catch(() => {})
    }, 15_000)
    this.heartbeat.unref()
  }

  async pair(invitation: string): Promise<DeviceStatus> {
    await this.pending?.catch(() => {})
    if (this.client?.current) throw new Error('This profile already has a connected device.')
    const parsed = parseInvitation(invitation)
    await this.run(() => this.pairWith(parsed))
    return this.getStatus()
  }

  attachHandler(handler: DeviceHandler): () => void {
    if (this.handler) throw new Error('A device tool handler is already attached.')
    this.handler = handler
    return () => { if (this.handler === handler) this.handler = undefined }
  }

  async *requestFrames(operation: string, params: unknown, requestId: string = randomUUID(), signal?: AbortSignal) {
    if (!this.client?.current) throw new Error('Device is offline.')
    const deadline = AbortSignal.timeout(operation === 'persona.turn.events' ? 310_000 : 32_000)
    const lifetime = AbortSignal.any([this.lifetime.signal, deadline, ...(signal ? [signal] : [])])
    yield* this.client.request(operation, params, requestId, lifetime)
  }

  async request(operation: string, params: unknown, requestId?: string, signal?: AbortSignal): Promise<unknown> {
    for await (const frame of this.requestFrames(operation, params, requestId, signal)) {
      if (frame.terminal === true && Object.hasOwn(frame, 'result')) return frame.result
    }
    throw new Error('Central did not return a result.')
  }

  readState(key: string): Promise<unknown> {
    return loadJson(join(this.dataDirectory, 'state', id(key) + '.json'))
  }

  writeState(key: string, value: unknown): Promise<void> {
    return saveJson(join(this.dataDirectory, 'state', id(key) + '.json'), value)
  }

  removeState(key: string): Promise<void> {
    return rm(join(this.dataDirectory, 'state', id(key) + '.json'), { force: true })
  }

  async stop(): Promise<void> {
    this.lifetime.abort()
    clearInterval(this.heartbeat)
    await this.pending?.catch(() => {})
    await this.disconnect()
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.lifetime.signal.throwIfAborted()
    if (this.pending) throw new Error('Device is already connecting.')
    const previous = this.connectionGeneration()
    const task = action()
    this.pending = task
    try {
      await task
      this.error = undefined
    } catch (error) {
      this.error = error instanceof RpcError
        ? `Central rejected the device (HTTP ${error.code}).`
        : 'Could not connect the device. Check the invitation, central endpoint and device identity.'
      throw error
    } finally {
      this.pending = undefined
      const current = this.connectionGeneration()
      if (current && current !== previous) {
        for (const listener of this.listeners) listener()
      }
    }
  }

  private async pairWith(invitation: Invitation): Promise<void> {
    const { url, peerId, label, token } = invitation
    const address = { url, peerId }
    if (this.binding && (this.binding.url !== url || this.binding.peerId !== peerId)) {
      throw new Error('This DSH profile is already bound to another central endpoint.')
    }
    const remember = async (nodeId: string) => {
      const binding = { ...address, nodeId, label: label ?? this.binding?.label ?? hostname() }
      await saveJson(join(this.dataDirectory, 'device.json'), binding)
      this.binding = binding
    }
    const nodeId = await this.connect(address, token, remember)
    if (this.binding?.nodeId !== nodeId) {
      try {
        await remember(nodeId)
      } catch (error) {
        await this.disconnect()
        throw error
      }
    }
  }

  private async connect(
    address: CentralAddress, token?: string, onPaired?: (nodeId: string) => Promise<void>,
  ): Promise<string> {
    await this.disconnect()
    const key = await identity(join(this.dataDirectory, 'identity.key'))
    const client = new DeviceClient()
    const session = await client.connect(key, address, (operation, params, signal) => {
      if (!this.handler) throw new Error('No tools are available on this device.')
      return this.handler(operation, params, signal)
    }, this.lifetime.signal, token, onPaired)
    if (this.binding && !token && session.nodeId !== this.binding.nodeId) {
      await client.stop()
      throw new Error('Central returned a different device ID.')
    }
    this.client = client
    return session.nodeId
  }

  private async disconnect(): Promise<void> {
    const client = this.client
    this.client = undefined
    await client?.stop()
  }
}
