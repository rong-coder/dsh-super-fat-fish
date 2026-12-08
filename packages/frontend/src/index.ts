import type { Context } from '@deepseek-ai/cordis'
import type { Device } from 'dsh-super-fat-fish-daemon/types'
import { Persona, RequestError, record } from './persona.js'

export const name = 'super-fat-fish-frontend'
export const inject = ['connection', 'superFatFishDevice']

export const API_PATH = '/api/super-fat-fish/action'

interface Connection {
  readonly fetch: {
    register(route: {
      path: string
      methods: string[]
      requestBody: 'buffered'
      fetch(request: Request): Promise<Response>
    }): () => Promise<void>
  }
}

const headers = { 'cache-control': 'no-store' }

function json(value: unknown, status = 200): Response {
  return Response.json(value ?? null, { status, headers })
}

interface ToolControls {
  status(): Promise<unknown>
  configure(workspaceId: unknown): Promise<unknown>
}

export function createHandler(device: Device, tools?: () => ToolControls | undefined): (request: Request) => Promise<Response> {
  const persona = new Persona(device)
  return async request => {
    try {
      if (request.method !== 'POST') throw new RequestError(405, 'Use POST.')
      if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
        throw new RequestError(415, 'Expected a JSON request.')
      }
      const body = await request.text()
      if (Buffer.byteLength(body) > 640_000) throw new RequestError(413, 'Request is too large.')
      const input = record(JSON.parse(body))
      if (input.action === 'status') return json({ ...device.getStatus(), toolsAvailable: !!tools?.() })
      if (input.action === 'pair') {
        if (typeof input.invitation !== 'string') throw new RequestError(400, 'Enter your pairing invitation.')
        try {
          return json(await device.pair(input.invitation))
        } catch (error) {
          if (error instanceof Error && error.name === 'InvitationError') {
            throw new RequestError(400, error.message)
          }
          const message = device.getStatus().error ?? (error instanceof Error ? error.message : 'Pairing failed.')
          throw new RequestError(409, message)
        }
      }
      if (input.action === 'tools.status' || input.action === 'tools.configure') {
        const adapter = tools?.()
        if (!adapter) throw new RequestError(404, 'The device tool adapter is not installed.')
        if (input.action === 'tools.status') return json(await adapter.status())
        try {
          return json(await adapter.configure(input.workspaceId))
        } catch (error) {
          throw new RequestError(409, error instanceof Error ? error.message : 'Could not configure the device tool.')
        }
      }
      if (device.getStatus().state !== 'online') throw new RequestError(503, 'Device is offline.')
      const result = await persona.call(input, request.signal)
      if (input.action !== 'events') return json(result)
      return streamEvents(result as AsyncGenerator<Record<string, unknown>>)
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: 'Invalid JSON.' }, 400)
      if (error instanceof RequestError) return json({ error: error.message }, error.status)
      return json(failure(error), 502)
    }
  }
}

function failure(error: unknown): { error: string, centralCode?: number } {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (typeof code === 'number' && Number.isInteger(code)) {
    return { error: `Central rejected the request (HTTP ${code}).`, centralCode: code }
  }
  return { error: 'Connection interrupted. Central may already have received the request.' }
}

function streamEvents(iterator: AsyncGenerator<Record<string, unknown>>): Response {
  const encode = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next()
        if (result.done) controller.close()
        else controller.enqueue(encode.encode(JSON.stringify(result.value) + '\n'))
      } catch (error) {
        controller.enqueue(encode.encode(JSON.stringify(failure(error)) + '\n'))
        controller.close()
      }
    },
    async cancel() { await iterator.return(undefined) },
  })
  return new Response(stream, { headers: { ...headers, 'content-type': 'application/x-ndjson' } })
}

export function apply(ctx: Context): void {
  const connection = ctx.get('connection') as Connection
  const device = ctx.get('superFatFishDevice') as Device
  connection.fetch.register({
    path: API_PATH, methods: ['POST'], requestBody: 'buffered',
    fetch: createHandler(device, () => ctx.get('superFatFishTools') as ToolControls | undefined),
  })
}
