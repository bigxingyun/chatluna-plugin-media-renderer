import type { BrowserContext } from 'puppeteer-core'
import { launch, probe, type Session } from './browser.js'
import { bounded, Failure, heightLimit, MiB, type Request, type Settings, type Warn } from './contract.js'
import { capture } from './page.js'
import { InputParser } from './prepare.js'

// Core checks instanceof MediaError. Load the optional peer only when converting
// a failure, so loading the plugin without Media Core still works.
async function publicError(error: Failure) {
  const peer = 'chatluna-plugin-media-core'
  const core = await import(peer).catch(() => undefined)
  if (!core?.MediaError) return error
  return new core.MediaError(
    error.code,
    error.message,
    error.code === 'UNAVAILABLE' ? { reason: 'BACKEND_UNAVAILABLE' } : {}
  )
}

export function createBackend(settings: Settings, warn: Warn, start = launch) {
  let file: string | undefined
  let current: Promise<Session> | undefined
  let retiring: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let idle: NodeJS.Timeout | undefined
  const lifetime = new AbortController()
  const jobs = new Set<Promise<unknown>>()
  const parser = new InputParser()
  const signals = new Set<AbortSignal>()
  let startup: AbortController | undefined
  function cancelUnusedStart() {
    if (startup && ![...signals].some((signal) => !signal.aborted)) startup.abort()
  }

  function retire(owner: Promise<Session>) {
    if (owner !== current) return retiring ?? Promise.resolve()
    current = undefined
    clearTimeout(idle)
    const stopping = owner.then(
      (s) => s.stop(),
      () => {}
    )
    retiring = stopping
    stopping.then(
      () => {
        if (retiring === stopping) retiring = undefined
      },
      () => warn('浏览器回收失败，已暂停本实例，请检查进程及临时目录')
    )
    return stopping
  }
  async function acquire(signal: AbortSignal) {
    if (retiring) await retiring
    signal.throwIfAborted()
    if (!file) throw new Failure('UNAVAILABLE', '浏览器尚未通过探测')
    const previous = current
    if (previous && !(await previous).browser.connected) await retire(previous)
    if (retiring) await retiring
    signal.throwIfAborted()
    if (!current) {
      const controller = (startup = new AbortController())
      current = start(file, warn, controller.signal).finally(() => {
        if (startup === controller) startup = undefined
      })
    }
    const owner = current
    try {
      return { owner, session: await owner }
    } catch (error) {
      if (owner === current) current = undefined
      throw error
    }
  }
  async function render(request: Request, signal: AbortSignal) {
    const doc = await parser.parse(request, settings.markdownFontSize, signal)
    const { owner, session } = await acquire(signal)
    signal.throwIfAborted()
    let context: BrowserContext
    try {
      context = await bounded(
        session.browser.createBrowserContext({
          downloadBehavior: { policy: 'deny' }
        }),
        5000,
        '新建浏览器上下文超时'
      )
    } catch (error) {
      await retire(owner)
      throw error
    }
    let cleanup: Promise<void> | undefined
    function release() {
      return (cleanup ??= bounded(
        Promise.resolve().then(() => context.close()),
        1000,
        '关闭上下文超时'
      ).catch(async () => {
        warn('无法确认页面关闭，回收所属浏览器')
        await retire(owner)
        throw new Failure('PROCESS', '页面关闭异常，已回收浏览器')
      }))
    }
    const interrupted = Promise.withResolvers<never>()
    const abort = () => interrupted.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const page = await bounded(Promise.race([context.newPage(), interrupted.promise]), 5000, '创建页面超时')
      signal.throwIfAborted()
      const fail = () => interrupted.reject(new Failure('PROCESS', '浏览器页面崩溃'))
      page.on('error', fail)
      try {
        return await Promise.race([capture(page, request, doc, signal), interrupted.promise])
      } finally {
        page.off('error', fail)
      }
    } finally {
      signal.removeEventListener('abort', abort)
      await release()
    }
  }
  async function run(request: Request, external: AbortSignal) {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new Failure('TIMEOUT', '渲染执行超时')), settings.timeoutMs)
    const signal = AbortSignal.any([external, lifetime.signal, deadline.signal])
    signals.add(signal)
    signal.addEventListener('abort', cancelUnusedStart, { once: true })
    try {
      const result = await render(request, signal)
      signal.throwIfAborted()
      return result
    } catch (e) {
      if (external.aborted) throw external.reason
      const error = signal.aborted ? signal.reason : e
      const failure = error instanceof Failure ? error : new Failure('PROCESS', '浏览器执行失败或进程已退出')
      if (failure.code === 'UNAVAILABLE' || failure.code === 'PROCESS') warn(failure.message)
      throw await publicError(failure)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancelUnusedStart)
      signals.delete(signal)
      cancelUnusedStart()
    }
  }
  // Check both the idle deadline and available system/cgroup memory. Core still
  // accounts for every new admission, even when the browser has stayed warm.
  async function idleCheck(deadline: number) {
    if (jobs.size || closing) return
    const remaining = deadline - performance.now()
    if (remaining <= 0 || process.availableMemory() < 640 * MiB) {
      await Promise.all([parser.clear(), current && retire(current)])
      return
    }
    idle = setTimeout(
      () => {
        void idleCheck(deadline).catch(() => warn('空闲资源回收失败'))
      },
      Math.min(1000, Math.ceil(remaining))
    )
    idle.unref()
  }
  return {
    id: 'media-renderer',
    mode: 'extension' as const,
    label: 'Media Renderer',
    capabilities: ['html->png', 'markdown->png'] as const,
    autoHeight: true,
    monitorable: false,
    estimate(request: Request) {
      return {
        kind: 'render' as const,
        unknown: true,
        cpuThreads: 1,
        memoryBytes: 192 * MiB + request.width * heightLimit(request) * 12,
        diskBytes: 48 * MiB
      }
    },
    async probe(signal: AbortSignal) {
      if (closing) return { available: false, reason: '后端已关闭' }
      const result = await probe(settings.executablePath, signal)
      file = result.file
      if (result.reason) warn(result.reason)
      return { available: !!file, reason: result.reason }
    },
    async execute(request: Request, { signal }: { signal: AbortSignal; workdir: string }) {
      if (closing) throw await publicError(new Failure('CLOSED', '后端已关闭'))
      // Core admits at most four jobs. Never create a second queue.
      if (jobs.size >= 4) throw await publicError(new Failure('BUSY', '页面并发已达上限'))
      clearTimeout(idle)
      const job = run(request, signal)
      jobs.add(job)
      try {
        return await job
      } finally {
        jobs.delete(job)
        if (!jobs.size && !closing) await idleCheck(signal.aborted ? 0 : performance.now() + settings.idleMs)
      }
    },
    close() {
      return (closing ??= (async () => {
        clearTimeout(idle)
        lifetime.abort(new Failure('CLOSED', '渲染后端已卸载'))
        await Promise.allSettled([...jobs])
        await parser.clear()
        if (current) await retire(current)
        if (retiring) await retiring
      })())
    }
  }
}
