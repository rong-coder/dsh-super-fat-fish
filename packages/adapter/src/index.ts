import type { Context } from '@deepseek-ai/cordis'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { ToolsService } from '@deepseek-ai/dsh-tools'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import type { Device } from 'dsh-super-fat-fish-daemon/types'
import { DeviceTools } from './tools.js'

export const name = 'super-fat-fish-adapter'
export const inject = ['superFatFishDevice', 'agents', 'tools']

interface Config {
  workspace?: string
  agentPreset?: string
}

interface AgentPresets {
  mount(ctx: Context, id: string): Promise<{ id: string }>
}

export function apply(ctx: Context, config?: Config): void {
  const device = ctx.get('superFatFishDevice') as Device
  const agents = ctx.get('agents') as AgentRegistry
  const tools = ctx.get('tools') as ToolsService
  const workspaces = () => ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined
  const adapter = new DeviceTools(device, agents, tools, workspaces, {
    workspace: config?.workspace,
    agentSetup: () => {
      const presets = ctx.get('agentPresets') as AgentPresets | undefined
      if (!presets) return {}
      // Web disables global filesystem tools. Mount the profile's Native
      // preset in this device-owned scope before inspecting its catalog.
      const agentPreset = config?.agentPreset ?? 'standard'
      return {
        meta: { agentPreset },
        setup: async agentCtx => { await presets.mount(agentCtx, agentPreset) },
      }
    },
  })
  ctx.effect(() => () => adapter.dispose())
  ctx.provide('superFatFishTools', adapter)
}
