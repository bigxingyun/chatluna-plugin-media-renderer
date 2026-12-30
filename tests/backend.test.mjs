import { Context } from 'cordis'
import { EventEmitter, getEventListeners } from 'node:events'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createBackend } from '../lib/backend.js'
import { chromeArgs, probe } from '../lib/browser.js'
import { Failure } from '../lib/contract.js'
import * as plugin from '../lib/index.js'
import { tiny, html } from './samples.mjs'
import { InputParser } from '../lib/prepare.js'

const options = plugin.Config({ executablePath: process.execPath })
const ctx = () => ({ signal: new AbortController().signal, workdir: '' })
async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('timeout: ' + check)
}
function pageMock() {
  const page = Object.assign(new EventEmitter(), {
    async setJavaScriptEnabled(value) {
      assert.equal(value, false)
    },
    async setOfflineMode(value) {
      assert.equal(value, true)
    },
    async setBypassServiceWorker(value) {
      assert.equal(value, true)
    },
    async setCacheEnabled(value) {
      assert.equal(value, false)
    },
    async setRequestInterception(value) {
      assert.equal(value, true)
    },
    setDefaultTimeout() {},
    async setViewport(size) {
      assert.equal(size.deviceScaleFactor, 1)
    },
    async setContent() {},
    async evaluate() {
      return { width: 10, height: 10 }
    },
    async screenshot() {
      return new Uint8Array(10)
    }
  })
  return page
}
async function fixture(t, overrides = {}, startHook = async () => {}) {
  const state = { starts: 0, stops: 0, closes: 0, pages: [], logs: [] }
  const backend = createBackend(
    { ...options, ...overrides },
    (message) => state.logs.push(message),
    async (_file, _warn, signal) => {
      state.starts++
      await startHook(state, signal)
      const browser = {
        connected: true,
        async createBrowserContext() {
          const page = pageMock()
          state.pages.push(page)
          state.configure?.(page)
          return {
            async newPage() {
              return page
            },
            async close() {
              state.closes++
              await state.onClose?.(page)
            }
          }
        }
      }
      state.browser = browser
      return {
        browser,
        async stop() {
          state.stops++
          browser.connected = false
        }
      }
    }
  )
  t.after(() => backend.close())
  const result = await backend.probe(ctx().signal)
  assert(result.available, result.reason)
  return {
    backend,
    state,
    run: (signal = ctx().signal) => backend.execute(tiny, { signal, workdir: '' })
  }
}

test('native Cordis injection handles either load order and re-registers fresh instances', async (t) => {
  for (const first of [true, false]) {
    const root = new Context()
    t.after(() => root.fiber.dispose())
    const stack = []
    async function registry() {
      return root.plugin((parent) => {
        parent.provide('media_core_backend', {
          register(backend) {
            stack.push(backend)
            return () => {
              stack.splice(stack.indexOf(backend), 1)
              return true
            }
          }
        })
      })
    }
    let service = first ? await registry() : null
    const fiber = await root.plugin(plugin, options)
    if (!first) {
      assert.equal(stack.length, 0)
      service = await registry()
    }
    await until(() => stack.length === 1)
    const initial = stack[0]
    await service.dispose()
    await until(() => stack.length === 0)
    assert.equal((await initial.probe(ctx().signal)).available, false)
    await registry()
    await until(() => stack.length === 1)
    assert.notEqual(stack[0], initial)
    await fiber.dispose()
    await until(() => stack.length === 0)
  }
})
test('configuration rejects unbounded timer or font settings', () => {
  for (const config of [{ idleMs: -1 }, { idleMs: 1.25 }, { timeoutMs: Infinity }, { markdownFontSize: 100 }])
    assert.throws(() => plugin.Config(config))
})
test('cold descriptor, probe and estimate never start a browser', async (t) => {
  const { backend, state } = await fixture(t)
  assert.equal(backend.id, 'media-renderer')
  assert.equal(backend.mode, 'extension')
  assert.equal(backend.monitorable, false)
  assert.deepEqual(backend.capabilities, ['html->png', 'markdown->png'])
  assert.equal(backend.estimate(tiny).unknown, true)
  assert(backend.estimate(html).memoryBytes > backend.estimate(tiny).memoryBytes)
  assert.equal(state.starts, 0)
  assert((await probe('relative-path', ctx().signal)).reason)
  await assert.rejects(probe(process.execPath, AbortSignal.abort()), {
    name: 'AbortError'
  })
})
test('auto height estimates the upper bound and rejects unbounded requests before launch', async (t) => {
  const { backend, state } = await fixture(t)
  assert.equal(backend.autoHeight, true)
  assert.deepEqual(backend.estimate({ ...tiny, height: 'auto', maxHeight: 100 }), backend.estimate(tiny))
  for (const [request, code] of [
    [{ height: 'auto' }, 'INVALID'],
    [{ height: 'auto', maxHeight: 15 }, 'INVALID'],
    [{ height: 100, maxHeight: 100 }, 'INVALID'],
    [{ height: 'auto', maxHeight: 4097 }, 'LIMIT'],
    [{ width: 4096, height: 'auto', maxHeight: 2049 }, 'LIMIT']
  ])
    await assert.rejects(backend.execute({ ...tiny, ...request }, ctx()), {
      code
    })
  assert.equal(state.starts, 0)
})
test('one page measures, decodes once and screenshots just the settled viewport', async (t) => {
  const { backend, state } = await fixture(t)
  const sizes = [],
    resources = []
  let loads = 0,
    shots = 0
  state.configure = (page) => {
    page.setViewport = async ({ height }) => sizes.push(height)
    page.setContent = async () => loads++
    page.evaluate = async (_, images, auto) => {
      assert(auto)
      resources.push(images)
      return { width: 320, height: 77 }
    }
    page.screenshot = async (options) => {
      assert.equal(options.captureBeyondViewport, false)
      assert.equal(options.fullPage, undefined)
      shots++
      return new Uint8Array(1)
    }
  }
  const result = await backend.execute({ ...tiny, height: 'auto', maxHeight: 4096 }, ctx())
  assert.equal(result.height, 77)
  assert.deepEqual(sizes, [16, 77])
  assert.deepEqual(resources, [[], null])
  assert.deepEqual([state.starts, state.pages.length, state.closes, loads, shots], [1, 1, 1, 1, 1])
})
test('unstable or overflowing layouts never take a screenshot', async (t) => {
  const { backend, state } = await fixture(t)
  let evaluations = 0,
    shots = 0
  state.configure = (page) => {
    page.evaluate = async () => ({ width: 320, height: 30 + ++evaluations })
    page.screenshot = async () => {
      shots++
      return new Uint8Array()
    }
  }
  for (const [maxHeight, code] of [
    [100, 'INVALID'],
    [30, 'LIMIT']
  ])
    await assert.rejects(backend.execute({ ...tiny, height: 'auto', maxHeight }, ctx()), { code })
  assert.deepEqual([evaluations, shots, state.closes], [4, 0, 2])
})
test('abort between layout passes closes the context without encoding', async (t) => {
  const { backend, state } = await fixture(t)
  const controller = new AbortController()
  let shots = 0
  state.configure = (page) => {
    page.evaluate = async () => {
      controller.abort()
      return { width: 320, height: 88 }
    }
    page.screenshot = async () => {
      shots++
      return new Uint8Array()
    }
  }
  await assert.rejects(
    backend.execute({ ...tiny, height: 'auto', maxHeight: 100 }, { signal: controller.signal }),
    { name: 'AbortError' }
  )
  assert.deepEqual([shots, state.closes, state.stops], [0, 1, 1])
})
test('pending fonts and image layout cannot return success after timeout', async (t) => {
  const { backend, state } = await fixture(t, { timeoutMs: 1200, idleMs: 0 })
  let entered = false, rejected, shots = 0
  state.configure = (page) => {
    page.evaluate = async () => { entered = true; return new Promise((_, reject) => { rejected = reject }) }
    page.screenshot = async () => { shots++; return new Uint8Array(1) }
  }
  state.onClose = () => rejected?.(new Error('closed'))
  const run = backend.execute({ ...tiny, height: 'auto', maxHeight: 100 }, ctx())
  await assert.rejects(run, { code: 'TIMEOUT' })
  assert(entered)
  assert.deepEqual([shots, state.closes, state.stops], [0, 1, 1])
})
test('memory pressure retires the warm session immediately', async (t) => {
  const { state, run } = await fixture(t, { idleMs: 60000 })
  t.mock.method(process, 'availableMemory', () => 128 * 1024 ** 2)
  await run()
  assert.equal(state.stops, 1)
  await run()
  assert.deepEqual([state.starts, state.stops], [2, 2])
})
test('one spare parser, isolated concurrent inputs, no reuse after failure or disposal', async (t) => {
  const parser = new InputParser()
  t.after(() => parser.clear())
  const parse = (content) => parser.parse({ ...tiny, content }, 18, ctx().signal)
  await parse('first')
  const worker = parser.spare
  assert(worker)
  const next = await parse('second')
  assert.equal(parser.spare, worker)
  assert(!next.html.includes('>first<'))
  const results = await Promise.all(['one', 'two'].map(parse))
  assert(results[0].html.includes('>one<') && results[1].html.includes('>two<'))
  const idle = parser.spare
  await assert.rejects(parse('<script>'), { code: 'INVALID' })
  assert.equal(idle.threadId, -1)
  assert.equal(parser.spare, undefined)
  await parse('new')
  const final = parser.spare
  await parser.clear()
  assert.equal(final.threadId, -1)
})
test('pipe only, environment cannot disable sandbox', async (t) => {
  const old = process.env.PUPPETEER_DANGEROUS_NO_SANDBOX
  t.after(() => {
    if (old === undefined) delete process.env.PUPPETEER_DANGEROUS_NO_SANDBOX
    else process.env.PUPPETEER_DANGEROUS_NO_SANDBOX = old
  })
  process.env.PUPPETEER_DANGEROUS_NO_SANDBOX = 'true'
  const args = await chromeArgs('chrome', process.cwd())
  assert(args.includes('--remote-debugging-pipe'))
  assert(!args.some((arg) => arg.includes('no-sandbox') || arg.includes('remote-debugging-port')))
})
test('lazy single flight, fresh contexts, no page escaped, idle retirement', async (t) => {
  const gate = Promise.withResolvers()
  const { state, run } = await fixture(t, { idleMs: 40 }, () => gate.promise)
  const work = [run(), run(), run()]
  await until(() => state.starts === 1)
  await delay(120)
  gate.resolve()
  const results = await Promise.all(work)
  assert.equal(state.starts, 1)
  assert.equal(state.closes, 3)
  assert.equal(new Set(state.pages).size, 3)
  assert.deepEqual(Object.keys(results[0]).sort(), ['bytes', 'format', 'height', 'width'])
  await until(() => state.stops === 1)
  await run()
  assert.equal(state.starts, 2)
})
test('rejected content and pre-abort never launch Chrome', async (t) => {
  const { backend, state, run } = await fixture(t)
  await assert.rejects(backend.execute({ ...tiny, content: '<script>1</script>' }, ctx()), {
    code: 'INVALID'
  })
  await assert.rejects(run(AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(state.starts, 0)
})
test('startup failure and disconnection are recoverable', async (t) => {
  const { state, run } = await fixture(t, {}, async (state) => {
    if (state.starts === 1) throw new Failure('UNAVAILABLE', 'startup')
  })
  await assert.rejects(run(), { code: 'UNAVAILABLE' })
  await run()
  state.browser.connected = false
  await run()
  assert.equal(state.starts, 3)
  assert.equal(state.stops, 1)
  assert.equal(state.closes, 2)
})
test('cancellation during launch waits, never opens a late page', async (t) => {
  const gate = Promise.withResolvers()
  const { state, run } = await fixture(t, {}, () => gate.promise)
  const controller = new AbortController()
  const job = run(controller.signal)
  await until(() => state.starts === 1)
  controller.abort()
  gate.resolve()
  await assert.rejects(job, { name: 'AbortError' })
  assert.equal(state.pages.length, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})
test('one cancellation cannot stop another admitted job sharing the same launch', async (t) => {
  const gate = Promise.withResolvers()
  let launchSignal
  const { state, run } = await fixture(t, {}, (_, signal) => {
    launchSignal = signal
    return gate.promise
  })
  const controller = new AbortController()
  const cancelled = assert.rejects(run(controller.signal), {
    name: 'AbortError'
  })
  const other = run()
  await until(() => state.starts === 1)
  controller.abort()
  assert.equal(launchSignal.aborted, false)
  gate.resolve()
  await Promise.all([cancelled, other])
  assert.equal(state.starts, 1)
  assert.equal(state.pages.length, 1)
  assert.equal(state.closes, 1)
})
test('wait for context shutdown before completing and dispose idempotently', async (t) => {
  const { state, run, backend } = await fixture(t)
  const gate = Promise.withResolvers()
  state.onClose = () => gate.promise
  let returned = false
  const job = run().finally(() => (returned = true))
  await until(() => state.closes === 1)
  assert.equal(returned, false)
  gate.resolve()
  await job
  await Promise.all([backend.close(), backend.close()])
  assert.equal(state.stops, 1)
  await assert.rejects(run(), { code: 'CLOSED' })
})
test('failed context close retires the browser, next request gets a new one', async (t) => {
  const { state, run } = await fixture(t)
  state.onClose = async () => {
    throw Error('lost')
  }
  await assert.rejects(run(), { code: 'PROCESS' })
  assert.equal(state.stops, 1)
  assert(state.logs.some((s) => s.includes('回收')))
  state.onClose = undefined
  await run()
  assert.equal(state.starts, 2)
})
test('Core owns queueing, execution has a hard safety cap', async (t) => {
  const gate = Promise.withResolvers()
  const { state, run } = await fixture(t, {}, () => gate.promise)
  const jobs = Array.from({ length: 4 }, () => run())
  try {
    await assert.rejects(run(), { code: 'BUSY' })
  } finally {
    gate.resolve()
  }
  await Promise.all(jobs)
  assert.equal(state.closes, 4)
})

test('a hung context close triggers bounded shutdown rather than success', async (t) => {
  const { state, run } = await fixture(t)
  const gate = Promise.withResolvers()
  state.onClose = () => gate.promise
  try {
    await assert.rejects(run(), { code: 'PROCESS' })
  } finally {
    gate.resolve()
  }
  assert.equal(state.closes, 1)
  assert.equal(state.stops, 1)
})
test('page crash, execution timeout and cleanup remove listeners', async (t) => {
  const { state, run } = await fixture(t, { timeoutMs: 850 })
  const gate = Promise.withResolvers()
  state.configure = (page) => {
    page.screenshot = async () => {
      queueMicrotask(() => page.emit('error', Error('crash')))
      return gate.promise
    }
  }
  await assert.rejects(run(), { code: 'PROCESS' })
  state.configure = (page) => {
    page.screenshot = () => gate.promise
  }
  try {
    await assert.rejects(run(), { code: 'TIMEOUT' })
  } finally {
    gate.resolve()
  }
  await delay(10)
  assert.equal(state.closes, 2)
  for (const page of state.pages) assert.deepEqual(page.eventNames(), [])
})
test('interruption waits for actual context disposal before completion', async (t) => {
  const { state, run } = await fixture(t)
  const started = Promise.withResolvers(),
    closed = Promise.withResolvers()
  const capture = Promise.withResolvers()
  state.configure = (page) => {
    page.screenshot = () => {
      started.resolve()
      return capture.promise
    }
  }
  state.onClose = async () => {
    await closed.promise
    capture.reject(Error('closed'))
  }
  const controller = new AbortController()
  let settled = false
  const job = run(controller.signal).finally(() => (settled = true))
  await started.promise
  controller.abort()
  await until(() => state.closes === 1)
  assert.equal(settled, false)
  closed.resolve()
  await assert.rejects(job, { name: 'AbortError' })
  assert.equal(state.stops, 1)
  assert.deepEqual(state.pages[0].eventNames(), [])
})
