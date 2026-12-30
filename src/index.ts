import type { Context } from 'cordis'
import Schema from 'schemastery'
import { createBackend } from './backend.js'
import { launch } from './browser.js'
import type { Settings } from './contract.js'

export const name = 'media-renderer'
export const inject: string[] = []
export type Config = Partial<Settings>
export const Config: Schema<Config> = Schema.object({
  executablePath: Schema.string()
    .default('')
    .description('Chrome、Chromium 或 headless shell 的绝对路径，留空查找系统 Chrome'),
  idleMs: Schema.number()
    .min(0)
    .max(60000)
    .step(1)
    .default(5000)
    .description('最后一项任务结束后保留浏览器的毫秒数'),
  timeoutMs: Schema.number()
    .min(100)
    .max(30000)
    .step(1)
    .default(15000)
    .description('单次执行时限（毫秒），同时受 Core 总时限约束'),
  markdownFontSize: Schema.number()
    .min(12)
    .max(32)
    .step(1)
    .default(18)
    .description('Markdown 正文字号（像素）')
})
interface Registry {
  register(backend: ReturnType<typeof createBackend>): () => boolean
}
export function apply(ctx: Context, config: Config = {}) {
  const settings = Config({ ...config }) as Settings
  const log = ctx.logger(name)
  if (!ctx.get('media_core_backend')) log.info('等待 Media Core 提供 media_core_backend')
  ctx.inject(['media_core_backend'], (scope) => {
    const registry = (scope as Context & { media_core_backend: Registry }).media_core_backend
    const backend = createBackend(
      settings,
      (message) => log.warn(message),
      (file, warn, signal) => launch(file, warn, signal, (message) => log.info(message))
    )
    const unregister = registry.register(backend)
    scope.effect(() => async () => {
      unregister()
      await backend.close()
    })
  })
}
