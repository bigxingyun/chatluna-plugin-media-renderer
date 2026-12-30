import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, mkdtemp, rm, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { Browser } from 'puppeteer-core'
import { bounded, Failure, type Warn } from './contract.js'

export async function probe(configured: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (process.getuid?.() === 0) return { reason: '浏览器需要非 root 账号' }
  if (configured && !isAbsolute(configured)) return { reason: 'executablePath 必须是绝对路径' }
  const paths = configured
    ? [configured]
    : process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map((p) => join(p!, 'Google/Chrome/Application/chrome.exe'))
      : [
          '/usr/bin/google-chrome-stable',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/chrome-headless-shell'
        ]
  for (const file of paths) {
    try {
      signal.throwIfAborted()
      if (!(await stat(file)).isFile()) continue
      await access(file, constants.X_OK)
      signal.throwIfAborted()
      return { file }
    } catch {
      signal.throwIfAborted()
    }
  }
  return {
    reason: configured ? 'executablePath 不存在、不是文件或不可执行' : '未找到 Chrome，请配置 executablePath'
  }
}

export async function chromeArgs(file: string, profile: string) {
  const { defaultArgs } = await import('puppeteer-core')
  const args = await defaultArgs({
    userDataDir: profile,
    headless: basename(file).includes('headless-shell') ? 'shell' : true,
    args: [
      '--remote-debugging-pipe',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-component-update',
      '--disable-gpu',
      '--disable-crashpad-for-testing',
      '--renderer-process-limit=4',
      '--lang=zh-CN',
      '--no-proxy-server'
    ]
  })
  // puppeteer-core can add --no-sandbox from the parent environment.
  return args.filter(
    (arg) =>
      ![
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-popup-blocking',
        '--disable-ipc-flooding-protection'
      ].includes(arg)
  )
}

function exited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null || !child.pid
}
async function force(child: ChildProcess) {
  if (exited(child)) return
  if (process.platform === 'win32') {
    try {
      await promisify(execFile)(
        join(process.env.SystemRoot!, 'System32/taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 1500 }
      )
      return
    } catch {
      if (!exited(child)) child.kill('SIGKILL')
    }
  } else {
    try {
      process.kill(-child.pid!, 'SIGKILL')
    } catch {
      if (!exited(child)) child.kill('SIGKILL')
    }
  }
}
export interface Session {
  browser: Browser
  stop(): Promise<void>
}

// Own the process before the first protocol handshake. A failed connect must also
// reap the process and profile. CDP travels over inherited pipes, never a TCP port.
export async function launch(
  file: string,
  warn: Warn,
  signal: AbortSignal,
  info: Warn = () => {}
): Promise<Session> {
  signal.throwIfAborted()
  const [{ connect }, { PipeTransport }] = await Promise.all([
    import('puppeteer-core'),
    import('puppeteer-core/internal/node/PipeTransport.js')
  ])
  signal.throwIfAborted()
  const profile = await mkdtemp(join(tmpdir(), 'media-renderer-'))
  const clean = () =>
    bounded(
      rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }),
      3000,
      '清理浏览器临时目录超时'
    )
  let child: ChildProcess
  try {
    const args = await chromeArgs(file, profile)
    signal.throwIfAborted()
    child = spawn(file, args, {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
    })
  } catch {
    await clean()
    throw new Failure('UNAVAILABLE', '无法启动浏览器，请检查可执行文件与权限')
  }
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const onExit = () => {
    if (!exited(child)) {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid!, 'SIGKILL')
      } catch {
        /* Already exited. */
      }
    }
  }
  process.once('exit', onExit)
  child.once('close', () => process.off('exit', onExit))
  let diagnostic = '无法连接浏览器，请检查版本、运行库、沙箱和临时目录权限'
  child.on('error', () => {
    diagnostic = '无法启动浏览器进程，请检查文件格式和权限'
  })
  child.stderr!.on('data', (chunk: Buffer) => {
    if (
      /no usable sandbox|failed to move to new namespace|sandbox_linux\.cc|zygote_host_impl_linux\.cc/i.test(
        chunk.toString()
      )
    )
      diagnostic = '浏览器沙箱不可用，请检查非 root 账号和用户命名空间'
    if (/bad option|unknown option/i.test(chunk.toString()))
      diagnostic = '可执行文件不支持 Chrome 启动参数，请检查 executablePath'
    if (/shared libraries|cannot open shared object/i.test(chunk.toString()))
      diagnostic = '浏览器缺少系统动态库'
  })
  let browser: Browser | undefined
  let stopping: Promise<void> | undefined
  async function shutdown() {
    if (browser?.connected) {
      try {
        await bounded(Promise.all([browser.close(), closed]), 1000, '浏览器关闭超时')
      } catch {
        warn('浏览器关闭未确认，正在终止所属进程树')
      }
    }
    if (!exited(child)) await force(child)
    await bounded(closed, 2500, '未确认浏览器进程退出')
    await clean()
  }
  function stop() {
    return (stopping ??= shutdown())
  }
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (!child.pid || !child.stdio[3] || !child.stdio[4])
      throw new Failure('UNAVAILABLE', '浏览器进程启动失败')
    const pipe = new PipeTransport(
      child.stdio[3] as NodeJS.WritableStream,
      child.stdio[4] as NodeJS.ReadableStream,
      () => undefined
    )
    const connecting = connect({
      transport: pipe,
      protocolTimeout: 5000,
      defaultViewport: null,
      logger: () => undefined
    })
    browser = await bounded(Promise.race([connecting, cancelled.promise]), 8000, '浏览器启动超时')
    const version = await Promise.race([browser.version(), cancelled.promise])
    const major = Number(/(?:HeadlessChrome|Chrome|Chromium)\/(\d+)/.exec(version)?.[1])
    if (!(major >= 159 && major <= 160)) throw new Failure('UNAVAILABLE', '需要 Chrome / Chromium 159 或 160')
    info('已连接 ' + version)
    browser.once('disconnected', () => {
      if (!stopping) {
        warn('浏览器连接中断，将在下次任务重建')
        void stop().catch(() => warn('断开后清理浏览器失败'))
      }
    })
    return { browser, stop }
  } catch (e) {
    await stop()
    throw e instanceof Failure ? e : new Failure('UNAVAILABLE', diagnostic)
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
