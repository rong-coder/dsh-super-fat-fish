import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { DeviceService } from './device.js'

export { DeviceService } from './device.js'
export type { DeviceStatus } from './service.js'
export { RpcError } from './connection.js'
export { loadJson, saveJson } from './storage.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    superFatFishDevice: DeviceService
  }
}

export const name = 'super-fat-fish-daemon'
export const inject = ['profileContext']

interface Config {
  invitationFile?: string
}

export function apply(ctx: Context, config?: Config): void {
  const profile = ctx.get('profileContext') as { dir: string }
  if (config?.invitationFile && !isAbsolute(config.invitationFile)) {
    throw new Error('Use an absolute path for the local invitation file.')
  }
  const device = new DeviceService(join(profile.dir, 'super-fat-fish'), config?.invitationFile)
  ctx.effect(() => {
    device.start()
    return () => device.stop()
  })
  ctx.provide('superFatFishDevice', device)
}
