export interface DeviceStatus {
  state: 'unpaired' | 'connecting' | 'online' | 'offline'
  nodeId?: string
  label?: string
  error?: string
}

export type DeviceHandler = (
  operation: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>

export interface Device {
  readonly dataDirectory: string
  getStatus(): DeviceStatus
  connectionGeneration(): string | undefined
  onConnect(listener: () => void): () => void
  pair(invitation: string): Promise<DeviceStatus>
  attachHandler(handler: DeviceHandler): () => void
  requestFrames(operation: string, params: unknown, requestId?: string, signal?: AbortSignal):
    AsyncIterable<Record<string, unknown>>
  request(operation: string, params: unknown, requestId?: string, signal?: AbortSignal): Promise<unknown>
  readState(key: string): Promise<unknown>
  writeState(key: string, value: unknown): Promise<void>
  removeState(key: string): Promise<void>
}
