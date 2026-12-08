import { randomUUID } from 'node:crypto'
import { createLibp2p } from 'libp2p'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@libp2p/noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { peerIdFromString } from '@libp2p/peer-id'
import { multiaddr } from '@multiformats/multiaddr'
import type { Connection, PrivateKey, Stream } from '@libp2p/interface'
import { HEARTBEAT, PAIR, RPC, id, object, one, send } from './protocol.js'
import { readResponses } from './responses.js'
import type { DeviceHandler } from './service.js'

export interface CentralAddress {
  url: string
  peerId: string
}

export interface Invitation extends CentralAddress {
  token: string
  expiresAt: number
  label?: string
}

export interface DeviceSession {
  nodeId: string
  generation: string
}

export class RpcError extends Error {
  constructor(readonly code: number) {
    super(`Central rejected the request (HTTP ${code}).`)
  }
}

export class InvitationError extends Error {
  override name = 'InvitationError'
}

export function centralAddress(value: Record<string, unknown>): CentralAddress {
  if (typeof value.url !== 'string' || typeof value.peerId !== 'string') {
    throw new InvitationError('The invitation must include a WSS URL and central peer ID.')
  }
  let url: URL
  try {
    url = new URL(value.url)
    peerIdFromString(value.peerId)
  } catch {
    throw new InvitationError('The invitation has an invalid URL or central peer ID.')
  }
  if (url.protocol !== 'wss:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new InvitationError('Use a WSS URL with no credentials, path, query or fragment.')
  }
  return { url: url.href, peerId: value.peerId }
}

export function parseInvitation(input: string): Invitation {
  if (typeof input !== 'string' || input.length > 16_384) throw new InvitationError('Invalid invitation.')
  let value: Record<string, unknown>
  try {
    value = object(JSON.parse(input))
  } catch {
    throw new InvitationError('Paste the JSON invitation issued by your central administrator.')
  }
  const address = centralAddress(value)
  if (typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) {
    throw new InvitationError('The invitation must include a valid one-time token and expiry.')
  }
  if (value.expiresAt <= Date.now()) throw new InvitationError('The invitation has expired.')
  const label = typeof value.label === 'string' ? value.label.trim().slice(0, 128) : undefined
  return { ...address, token: value.token, expiresAt: value.expiresAt, label }
}

function dialAddress(address: CentralAddress) {
  const url = new URL(address.url)
  const host = url.hostname
  const addressHost = host.startsWith('[') ? `/ip6/${host.slice(1, -1)}`
    : /^\d+(?:\.\d+){3}$/.test(host) ? `/ip4/${host}` : `/dns4/${host}`
  return multiaddr(`${addressHost}/tcp/${url.port || '443'}/tls/ws/p2p/${address.peerId}`)
}

function checkError(frame: Record<string, unknown>): void {
  if (frame.type === 'error') throw new RpcError(Number.isInteger(frame.code) ? Number(frame.code) : 502)
}

export class DeviceClient {
  private node: Awaited<ReturnType<typeof createLibp2p>> | undefined
  private connection: Connection | undefined
  private session: DeviceSession | undefined

  get current(): DeviceSession | undefined {
    return this.connection?.status === 'open' ? this.session : undefined
  }

  async connect(
    key: PrivateKey,
    address: CentralAddress,
    handle: DeviceHandler,
    signal: AbortSignal,
    token?: string,
    onPaired?: (nodeId: string) => Promise<void>,
  ): Promise<DeviceSession> {
    try {
      signal.throwIfAborted()
      this.node = await createLibp2p({
        privateKey: key, transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
      })
      await this.node.handle(RPC, (stream, connection) => this.reverse(stream, connection, handle, signal))
      this.connection = await this.node.dial(dialAddress(address), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      if (this.connection.remotePeer.toString() !== address.peerId) throw new Error('Central identity mismatch.')
      try {
        return await this.heartbeat(signal)
      } catch (error) {
        if (!token || !(error instanceof RpcError) || ![403, 404].includes(error.code)) throw error
      }
      const pairing = await this.exchange(PAIR, { token }, signal)
      await onPaired?.(id(pairing.nodeId))
      return await this.heartbeat(signal)
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async heartbeat(signal: AbortSignal): Promise<DeviceSession> {
    const requestId = randomUUID()
    const reply = await this.exchange(HEARTBEAT, { id: requestId }, signal)
    if (reply.id !== requestId) throw new Error('Invalid heartbeat response ID.')
    const session = { nodeId: id(reply.nodeId), generation: id(reply.generation) }
    if (this.session && (session.nodeId !== this.session.nodeId || session.generation !== this.session.generation)) {
      throw new Error('Central changed the current connection binding.')
    }
    this.session ??= session
    return this.session
  }

  async *request(operation: string, params: unknown, requestId: string, signal: AbortSignal) {
    const session = this.current
    if (!session) throw new Error('Device is offline.')
    const stream = await this.open(RPC, signal)
    const release = this.bindAbort(stream, signal)
    try {
      await send(stream, { id: requestId, operation, params })
      for await (const frame of readResponses(stream, requestId, session.generation)) {
        if (frame.nodeId !== undefined && frame.nodeId !== session.nodeId) throw new Error('Invalid response node.')
        if (this.current !== session) throw new Error('Connection changed; request result is unknown.')
        checkError(frame)
        yield frame
      }
    } finally {
      release()
      stream.abort(new Error('Request ended.'))
    }
  }

  private async exchange(protocol: string, body: unknown, signal: AbortSignal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
    const stream = await this.open(protocol, deadline)
    const release = this.bindAbort(stream, deadline)
    try {
      await send(stream, body)
      const reply = await one(stream)
      checkError(reply)
      return reply
    } finally {
      release()
      await stream.close({ signal: deadline }).catch(() => stream.abort(new Error('Exchange ended.')))
    }
  }

  private open(protocol: string, signal: AbortSignal): Promise<Stream> {
    if (this.connection?.status !== 'open') throw new Error('Device is offline.')
    return this.connection.newStream(protocol, { signal })
  }

  private bindAbort(stream: Stream, signal: AbortSignal) {
    const abort = () => stream.abort(new Error('Request cancelled.'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    return () => signal.removeEventListener('abort', abort)
  }

  private async reverse(stream: Stream, connection: Connection, handle: DeviceHandler, signal: AbortSignal) {
    const session = this.current
    if (!session || connection.id !== this.connection?.id) {
      stream.abort(new Error('Stale central connection.'))
      return
    }
    const closed = new AbortController()
    const abort = () => closed.abort()
    stream.addEventListener('close', abort, { once: true })
    const deadline = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(28_000)])
    const release = this.bindAbort(stream, deadline)
    try {
      const request = await one(stream)
      if (request.nodeId !== session.nodeId || request.generation !== session.generation) {
        throw new Error('Invalid reverse request binding.')
      }
      const requestId = id(request.id)
      const operation = String(request.operation)
      const result = await handle(operation, object(request.params), deadline)
      deadline.throwIfAborted()
      if (this.current !== session) throw new Error('Stale central connection.')
      await send(stream, { id: requestId, ...session, result })
      await stream.close({ signal: deadline })
    } catch {
      stream.abort(new Error('Device request failed.'))
    } finally {
      stream.removeEventListener('close', abort)
      release()
    }
  }

  async stop(): Promise<void> {
    this.session = undefined
    const node = this.node
    this.connection = undefined
    this.node = undefined
    await node?.stop()
  }
}
