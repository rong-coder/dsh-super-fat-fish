import { createHash } from 'node:crypto'
import type { Device } from 'dsh-super-fat-fish-daemon/types'

export class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Expected an object.')
  return value as Record<string, unknown>
}

export function resourceId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new RequestError(400, 'Invalid resource ID.')
  }
  return value
}

function positivePage(value: unknown, lower: number, upper: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < lower || value > upper) {
    throw new RequestError(400, 'Invalid history page.')
  }
  return value
}

export class Persona {
  private readonly pending = new Map<string, { draft: string, result: Promise<unknown> }>()

  constructor(private readonly device: Device) {}

  async call(input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const send = (operation: string, params: unknown) => this.device.request(operation, params, undefined, signal)
    switch (input.action) {
      case 'session':
        return send('persona.session.get', {})
      case 'history':
        return send('persona.history.get', {
          after: positivePage(input.after, 0, Number.MAX_SAFE_INTEGER),
          limit: positivePage(input.limit, 1, 100),
        })
      case 'send':
        return this.submit(input, signal)
      case 'turn':
        return send('persona.turn.get', { turnId: resourceId(input.turnId) })
      case 'stop':
        return send('persona.turn.abort', { turnId: resourceId(input.turnId) })
      case 'decide':
        if (input.decision !== 'approve' && input.decision !== 'deny') throw new RequestError(400, 'Invalid approval decision.')
        return send('persona.approval.decide', { callId: resourceId(input.callId), decision: input.decision })
      case 'events':
        return this.events(resourceId(input.turnId), signal)
      default:
        throw new RequestError(400, 'Unknown Persona action.')
    }
  }

  private async submit(input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const requestId = resourceId(input.requestId)
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 100_000) {
      throw new RequestError(400, 'Enter a message of up to 100,000 characters.')
    }
    const params = { text: input.text, sessionId: input.sessionId == null ? undefined : resourceId(input.sessionId) }
    const draft = JSON.stringify(params)
    const previous = this.pending.get(requestId)
    if (previous) {
      if (previous.draft !== draft) throw new RequestError(409, 'This request already has a different message.')
      return previous.result
    }
    const key = 'persona-' + createHash('sha256').update(requestId).digest('hex')
    const result = (async () => {
      const existing = await this.device.readState(key)
      if (existing !== undefined && existing !== draft) throw new RequestError(409, 'This request already has a different message.')
      if (existing === undefined) await this.device.writeState(key, draft)
      const response = await this.device.request('persona.turn.start', params, requestId, signal)
      resourceId(record(response).turnId)
      await this.device.removeState(key)
      return response
    })().finally(() => this.pending.delete(requestId))
    this.pending.set(requestId, { draft, result })
    return result
  }

  private async *events(turnId: string, signal: AbortSignal) {
    let sawTerminal = false
    for await (const frame of this.device.requestFrames('persona.turn.events', { turnId }, undefined, signal)) {
      if (frame.type !== 'event') continue
      if (typeof frame.data !== 'string') throw new Error('Invalid Persona event frame.')
      for (const event of decodeEvents(frame.data)) {
        if (typeof event.turnId === 'string' && event.turnId !== turnId) throw new Error('Persona event belongs to another turn.')
        yield event
        sawTerminal ||= ['completed', 'failed', 'cancelled'].includes(String(event.status))
      }
    }
    if (!sawTerminal) yield { disconnected: true }
  }
}

/** Node Manager frames contain complete SSE events, including optional comments. */
export function* decodeEvents(sse: string): Generator<Record<string, unknown>> {
  for (const event of sse.split(/\r?\n\r?\n/)) {
    const lines = event.split(/\r?\n/).filter(line => line === 'data' || line.startsWith('data:'))
    if (lines.length === 0) continue
    const payload = lines.map(line => line.slice(5).replace(/^ /, '')).join('\n')
    if (payload.length) yield record(JSON.parse(payload))
  }
}
