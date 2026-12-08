import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import type { AgentHandle, AgentRegistry, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { ToolsService } from '@deepseek-ai/dsh-tools'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import type { Device } from 'dsh-super-fat-fish-daemon/types'
import { Receipts, toolError } from './receipts.js'
import type { ToolReply } from './receipts.js'

interface Options {
  workspace?: string
  agentSetup?: () => Pick<CreateAgentOptions, 'meta' | 'setup'>
}

const readNote = {
  name: 'read_note',
  description: 'Read a UTF-8 text file from the device workspace selected by the user.',
  inputSchema: {
    type: 'object', properties: { path: { type: 'string', description: 'Path relative to the selected workspace.' } },
    required: ['path'], additionalProperties: false,
  },
} as const

interface Selected {
  root: string
  workspaceId?: string
  handle: AgentHandle
  lifetime: AbortController
}

export interface ToolStatus {
  selected: boolean
  workspaceId?: string
  candidates: { id: string, title: string, path: string }[]
  name: string
  sync: 'offline' | 'pending' | 'synced' | 'failed'
  confirmed?: { revision: string, count: number }
  error?: string
}

interface SyncState {
  generation: string
  revision: string
  confirmed?: { revision: string, count: number }
  error?: string
}

export class DeviceTools {
  private readonly lifetime = new AbortController()
  private readonly ready: Promise<void>
  private receiptStore: Receipts | undefined
  private selection: Selected | undefined
  private selectionError: string | undefined
  private dataDirectory: string | undefined
  private detach: (() => void) | undefined
  private unsubscribe: (() => void) | undefined
  private timer: NodeJS.Timeout | undefined
  private change: Promise<unknown> = Promise.resolve()
  private syncing: Promise<void> | undefined
  private needsSync = false
  private syncState: SyncState | undefined

  constructor(
    private readonly device: Device,
    private readonly agents: Pick<AgentRegistry, 'create'>,
    private readonly tools: Pick<ToolsService, 'schemas' | 'executable' | 'execute'>,
    private readonly workspaces: () => Pick<WorkspaceRegistry, 'list'> | undefined,
    private readonly options: Options = {},
  ) {
    this.ready = this.restore(options.workspace).catch(() => {
      this.selectionError = 'Could not load the device tools. Confirm the selected workspace and DSH tool configuration.'
    })
    this.detach = device.attachHandler((operation, params, signal) => this.reverse(operation, params, signal))
    this.unsubscribe = device.onConnect(() => { void this.sync() })
    this.timer = setInterval(() => { void this.sync() }, 15_000)
    this.timer.unref()
    void this.sync()
  }

  private async restore(fallbackWorkspace?: string): Promise<void> {
    await mkdir(this.device.dataDirectory, { recursive: true, mode: 0o700 })
    this.dataDirectory = await realpath(this.device.dataDirectory)
    this.receiptStore = new Receipts(join(this.dataDirectory, 'tool-receipts.sqlite'))
    const raw = await this.device.readState('device-tools')
    if (raw === undefined) {
      if (fallbackWorkspace) this.selection = await this.openWorkspace(fallbackWorkspace)
      return
    }
    if (typeof raw !== 'object' || raw === null || !('workspaceId' in raw)) throw new Error('Invalid saved tool selection.')
    if (raw.workspaceId === null) return
    if (typeof raw.workspaceId !== 'string') throw new Error('Invalid saved workspace.')
    this.selection = await this.registeredWorkspace(raw.workspaceId)
  }

  private candidates() {
    return (this.workspaces()?.list() ?? []).map(({ id, title, path }) => ({ id, title, path }))
  }

  async status(): Promise<ToolStatus> {
    await this.ready
    const catalog = this.catalog()
    const revision = catalogRevision(catalog)
    const generation = this.device.connectionGeneration()
    const synced = this.syncState?.generation === generation && this.syncState?.revision === revision ? this.syncState : undefined
    return {
      name: readNote.name,
      candidates: this.candidates(),
      selected: catalog.length > 0,
      workspaceId: this.selection?.workspaceId,
      sync: !generation ? 'offline' : synced?.error ? 'failed' : synced?.confirmed ? 'synced' : 'pending',
      confirmed: synced?.confirmed,
      error: this.selectionError ?? synced?.error,
    }
  }

  configure(workspaceId: unknown): Promise<ToolStatus> {
    const next = this.change.then(async () => {
      await this.ready
      this.lifetime.signal.throwIfAborted()
      if (workspaceId !== null && typeof workspaceId !== 'string') throw new Error('Select a DSH workspace.')
      const selection = workspaceId === null ? undefined : await this.registeredWorkspace(workspaceId)
      try {
        await this.device.writeState('device-tools', { workspaceId })
      } catch (error) {
        await selection?.handle.dispose()
        throw error
      }
      const previous = this.selection
      this.selection = selection
      this.selectionError = undefined
      this.syncState = undefined
      previous?.lifetime.abort()
      await previous?.handle.dispose()
      void this.sync()
      return this.status()
    })
    this.change = next.catch(() => {})
    return next
  }

  private registeredWorkspace(id: string): Promise<Selected> {
    const workspace = this.candidates().find(candidate => candidate.id === id)
    if (!workspace) throw new Error('The selected DSH workspace is unavailable.')
    return this.openWorkspace(workspace.path, id)
  }

  private async openWorkspace(workspace: string, workspaceId?: string): Promise<Selected> {
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw new Error('Use an absolute workspace directory.')
    const root = await realpath(workspace)
    if (!(await stat(root)).isDirectory() || (this.dataDirectory && inside(this.dataDirectory, root))) {
      throw new Error('The selected directory cannot be shared.')
    }
    const scope = this.options.agentSetup?.()
    const handle = await this.agents.create({
      sessionId: randomUUID() as CreateAgentOptions['sessionId'],
      setup: scope?.setup,
      meta: { ...scope?.meta, cwd: root },
      signal: this.lifetime.signal,
    })
    if (!this.canRead(handle)) {
      await handle.dispose()
      throw new Error('The native DSH read tool is unavailable in this profile.')
    }
    return { root, workspaceId, handle, lifetime: new AbortController() }
  }

  private canRead(handle: AgentHandle): boolean {
    const { agent } = handle
    return this.tools.schemas(agent).some(schema => schema.name === 'read' && Object.hasOwn(
      (schema.parameters.properties as object | undefined) ?? {}, 'file_path',
    )) && !!this.tools.executable('read', agent)
  }

  private catalog() {
    const current = this.selection
    return current && (!current.workspaceId || this.candidates().some(workspace => workspace.id === current.workspaceId))
      && this.canRead(current.handle) ? [readNote] : []
  }

  private sync(): Promise<void> | undefined {
    if (this.lifetime.signal.aborted) return
    this.needsSync = true
    this.syncing ??= this.drainSync().finally(() => { this.syncing = undefined })
    return this.syncing
  }

  private async drainSync(): Promise<void> {
    while (this.needsSync && !this.lifetime.signal.aborted) {
      this.needsSync = false
      try {
        await this.synchronize()
      } catch {
        this.selectionError = 'Could not inspect the device tool directory.'
      }
    }
  }

  private async synchronize(): Promise<void> {
    await this.ready
    const generation = this.device.connectionGeneration()
    if (!generation || this.lifetime.signal.aborted || !this.receiptStore) return
    const tools = this.catalog()
    const revision = catalogRevision(tools)
    if (this.syncState?.generation === generation && this.syncState.revision === revision && this.syncState.confirmed) return
    const sync: SyncState = { generation, revision }
    this.syncState = sync
    try {
      const result = await this.device.request('tools.sync', { revision }, undefined, this.lifetime.signal)
      if (typeof result !== 'object' || result === null ||
          !('revision' in result) || result.revision !== revision || !('count' in result) || result.count !== tools.length) {
        throw new Error('Central did not confirm the tool directory.')
      }
      sync.confirmed = { revision, count: tools.length }
    } catch (error) {
      sync.error = error instanceof Error && 'code' in error && typeof error.code === 'number'
        ? `Central did not accept tool synchronization (HTTP ${error.code}).`
        : 'Central did not confirm the tool directory.'
    }
  }

  private async reverse(operation: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    await this.ready
    if (operation !== 'tool.call') throw new Error('Unsupported device operation.')
    if (params.method === 'tools/list') {
      if (params.cursor != null) return { tools: [] }
      return { tools: this.catalog() }
    }
    if (params.method !== 'tools/call') throw new Error('Unsupported device tool request.')
    const { callId, name, arguments: raw } = params
    if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(callId)) throw new Error('Invalid central call ID.')
    if (name !== readNote.name) return toolError('This device does not export that tool.')
    if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 1 || !('path' in raw) ||
        typeof raw.path !== 'string' || raw.path.length > 4096) return toolError('Supply one relative path.')
    const nodeId = this.device.getStatus().nodeId
    if (!nodeId || !this.receiptStore) throw new Error('Device receipts are unavailable.')
    const path = raw.path
    const selected = this.catalog().length ? this.selection : undefined
    const fingerprint = createHash('sha256').update(JSON.stringify([name, path])).digest('hex')
    return this.receiptStore.execute(nodeId + ':' + callId, fingerprint, () => {
      if (!selected) return Promise.resolve(toolError('The device no longer exports this tool.'))
      return this.read(selected, callId, path, AbortSignal.any([signal, selected.lifetime.signal, this.lifetime.signal]))
    })
  }

  private async read(selected: Selected, callId: string, path: string, signal: AbortSignal): Promise<ToolReply> {
    if (!path.trim() || path.includes('\0') || isAbsolute(path) || win32.isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
      return toolError('Use a path relative to the selected workspace.')
    }
    const requested = resolve(selected.root, path)
    if (!inside(selected.root, requested)) return toolError('The path is outside the selected workspace.')
    let target: string
    try {
      if (await realpath(selected.root) !== selected.root) return toolError('The selected workspace has moved.')
      target = await realpath(requested)
    } catch {
      return toolError('The file does not exist or cannot be accessed.')
    }
    if (!inside(selected.root, target) || (this.dataDirectory && inside(this.dataDirectory, target))) {
      return toolError('The path is outside the files shared by the selected workspace.')
    }
    signal.throwIfAborted()
    const input: Parameters<ToolsService['execute']>[0] = {
      agent: selected.handle.agent, signal, calls: [{
        type: 'tool-call',
        id: callId as Parameters<ToolsService['execute']>[0]['calls'][number]['id'],
        name: 'read', arguments: JSON.stringify({ file_path: target }),
      }],
    }
    const batch = await this.tools.execute(input)
    signal.throwIfAborted()
    const result = batch.results[0]?.result
    if (!result) throw new Error('DSH did not confirm the tool result.')
    const content = result.content.flatMap(block => block.type === 'text' ? [{ type: 'text' as const, text: block.text }] : [])
    if (!content.length) return toolError('The DSH read tool returned no text.')
    return { content, ...(result.isError ? { isError: true } : {}) }
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    this.detach?.()
    this.unsubscribe?.()
    clearInterval(this.timer)
    await this.ready
    await this.change
    await this.syncing
    await this.receiptStore?.close()
    await this.selection?.handle.dispose()
  }
}

function catalogRevision(tools: readonly typeof readNote[]): string {
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex')
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}
