import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { mkdir, readdir, writeFile, mkdtemp } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { html, markdown, tiny } from './samples.mjs'
import { monitor } from './monitor.mjs'
import { panel } from './panel.mjs'

const { CHATLUNA_V2_DIR, CHROME_PATH } = process.env
assert(CHATLUNA_V2_DIR && CHROME_PATH, 'Set CHATLUNA_V2_DIR and CHROME_PATH')
if (process.env.RENDERER_FIXTURE_DIR) process.chdir(process.env.RENDERER_FIXTURE_DIR)
const dir = await mkdtemp(resolve('run-'))
const tmp = join(dir, 'tmp')
await mkdir(tmp)
process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp
process.env.CHATLUNA_DATA = join(dir, 'data')
const host = createRequire(resolve(CHATLUNA_V2_DIR, 'package.json'))
const load = (name) => import(pathToFileURL(host.resolve(name)))
const installed = createRequire(resolve('package.json'))
const renderer = 'chatluna-plugin-media-renderer',
  coreName = 'chatluna-plugin-media-core'
for (const name of [renderer, coreName])
  assert(installed.resolve(name).startsWith(resolve('node_modules', name)))
const { Context } = await load('cordis')
const ctx = new Context()
ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
const log = (title, data) => console.log(title, JSON.stringify(data))
const report = {
  platform: process.platform,
  node: process.version,
  cordis: host('cordis/package.json').version,
  renderer: installed(renderer + '/package.json').version,
  core: installed(coreName + '/package.json').version,
  checks: [],
  errors: [],
  samples: [],
  series: [],
  diagnostics: [],
  dir: dir.split(/[\\/]/).at(-1)
}
function pass(check) {
  report.checks.push(check)
  log('PASS', check)
}
async function until(check, timeout = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('deadline: ' + check.toString())
}
async function mount(plugin, config) {
  const fiber = await ctx.plugin(plugin, config)
  assert.equal(fiber.state, 2, plugin.name)
  return fiber
}
async function add(name, config) {
  const id = await ctx.loader.root.create({ name, config })
  await ctx.loader.await()
  const entry = ctx.loader.resolve(id)
  await entry.fiber?.await()
  assert.equal(entry.fiber?.state, 2, name)
  return id
}
async function remove(id) {
  ctx.loader.root.remove(id)
  await ctx.loader.await()
}
const stats = () => ctx.get('media_core').stats()
const snapshots = () => ctx.get('media_core_backend').snapshots()
const core = (extra = {}) =>
  add(coreName, {
    renderMode: 'extension',
    maxQueue: 2,
    timeoutMs: 15000,
    concurrency: 1,
    ...extra
  })
const plugin = (extra = {}) => add(renderer, { executablePath: CHROME_PATH, ...extra })
const clients = {}
async function caller(name) {
  await mount({
    name,
    apply(parent) {
      parent.inject(['media_core'], (child) => {
        clients[name] = child.media_core.bind(name)
        child.effect(() => () => {
          delete clients[name]
        })
      })
    }
  })
}
async function ready() {
  await until(async () => clients.atlas && clients.notes && (await snapshots()).length === 1)
}
async function drain() {
  await until(
    () => stats().running === 0 && stats().waiting === 0 && stats().files === 0 && !stats().draining
  )
  await until(async () => !(await readdir(tmp)).some((s) => s.startsWith('chatluna-media-')))
}
async function empty() {
  await mon.sample((s) => s.count === 0)
  await until(async () => !(await readdir(tmp)).some((s) => s.startsWith('media-renderer-')))
}
async function failure(promise, code, reason) {
  await assert.rejects(promise, (e) => {
    const receipt = { code: e.code, reason: e.reason, message: e.message }
    report.errors.push(receipt)
    log('receipt', receipt)
    assert.equal(e.code, code)
    if (reason) assert.equal(e.reason, reason)
    return true
  })
}
async function render(client, request, options = {}, filename) {
  const start = performance.now()
  let id
  const file = await client.render(request, {
    priority: 'low',
    ...options,
    onTask: (t) => {
      id = t.id
      options.onTask?.(t)
    }
  })
  try {
    const bytes = await file.bytes(32 * 1024 ** 2)
    assert(id)
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(bytes.readUInt32BE(16), request.width)
    const height = bytes.readUInt32BE(20)
    if (request.height === 'auto') assert(height >= 16 && height <= request.maxHeight)
    else assert.equal(height, request.height)
    assert.equal(file.info.height, height)
    assert.equal(file.info.width, request.width)
    assert.equal(file.info.bytes, bytes.length)
    assert.equal(file.info.format, 'png')
    const result = {
      id,
      ms: Math.round(performance.now() - start),
      bytes: bytes.length,
      width: request.width,
      height,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
    if (filename) {
      await writeFile(join(dir, filename + '.png'), bytes)
      report.samples.push({ filename, ...result })
    }
    return result
  } finally {
    await file.dispose()
  }
}
const mon = await monitor()
const MiB = 1024 ** 2
const measure = async () => {
  const sample = await mon.sample()
  return { host: sample.host, browser: sample.browser, count: sample.count }
}
try {
  await mount((await load('@cordisjs/plugin-logger')).default)
  ctx.logger.exporter({
    export(message) {
      if (message.name === 'media-renderer')
        report.diagnostics.push({
          type: message.type,
          message: String(message.args[0])
        })
    }
  })
  await mount((await load('@cordisjs/plugin-loader')).default, {
    baseUrl: ctx.baseUrl
  })
  const runtime = await load('@chatluna/runtime-koishi')
  assert.equal(runtime.isKoishiManifest(installed(renderer + '/package.json')), false)
  await mount(runtime)
  await mount((await load('@chatluna/core')).default, {
    dataDir: process.env.CHATLUNA_DATA
  })
  assert.equal(ctx.get('chatluna').dataDir, process.env.CHATLUNA_DATA)
  const connect = await panel(ctx, mount, load)
  await caller('atlas')
  await caller('notes')
  let r = await plugin()
  assert.equal(ctx.get('media_core'), undefined)
  await empty()
  pass('native host, renderer before Core, no orphan execution')
  let c = await core({ renderMode: 'light' })
  await ready()
  const light = (await snapshots())[0]
  assert.equal(light.enabled, false)
  assert.equal(light.availability, 'unknown')
  const auto = (request, maxHeight = 1024) => ({
    ...request,
    height: 'auto',
    maxHeight
  })
  const article = auto(html),
    notes = auto(markdown)
  await failure(clients.atlas.render(auto(tiny)), 'UNAVAILABLE', 'BACKEND_DISABLED')
  await empty()
  pass('light mode and cold queries')
  await remove(c)
  await until(() => !clients.atlas)
  c = await core({ memoryBudgetBytes: 128 * MiB })
  await ready()
  await failure(clients.atlas.render(article), 'RESOURCE', 'MEMORY_LIMIT')
  await failure(clients.notes.render({ ...article, width: 4096, maxHeight: 4096 }), 'LIMIT')
  await failure(clients.notes.render({ ...tiny, width: 5000 }), 'LIMIT')
  await failure(clients.notes.render({ ...tiny, content: '测'.repeat(710000) }), 'LIMIT')
  await drain()
  await empty()
  pass('maximum canvas admission, side and input limits')
  await remove(c)
  await until(() => !clients.atlas)
  c = await core()
  await ready()
  await remove(r)
  await until(async () => !(await snapshots()).length)
  await failure(clients.atlas.render(article), 'UNAVAILABLE', 'BACKEND_MISSING')
  r = await plugin({ executablePath: join(dir, 'absent') })
  await ready()
  await failure(clients.atlas.render(tiny), 'UNAVAILABLE', 'BACKEND_UNAVAILABLE')
  assert.equal((await snapshots())[0].availability, 'unavailable')
  await remove(r)
  await until(async () => !(await snapshots()).length)
  await empty()
  pass('Core before renderer, missing backend and executable')
  r = await plugin()
  await ready()
  const read = await connect()
  const pre = await read('active')
  assert.equal(pre.backends[0].availability, 'unknown')
  assert.equal(pre.backends[0].monitorable, false)
  await empty()
  report.baseline = await measure()
  report.capacity = pre.resources
  log('resources', report.capacity)
  pass('authenticated cold panel does not launch Chrome')
  assert.equal((await snapshots())[0].autoHeight, true)
  const first = await render(clients.atlas, article, {}, 'html')
  const warm = await render(clients.notes, notes, {}, 'markdown')
  await drain()
  const history = await read()
  report.owners = history.tasks.rows.filter((row) => row.id === first.id || row.id === warm.id)
  assert.equal(report.owners.find((row) => row.id === first.id)?.clientId, 'atlas')
  assert.equal(report.owners.find((row) => row.id === warm.id)?.clientId, 'notes')
  assert(
    report.owners.every(
      (s) => s.backend === 'media-renderer' && s.status === 'completed' && s.estimated.unknown
    )
  )
  assert.equal(history.backends[0].availability, 'available')
  log('samples', report.samples)
  pass('HTML, Markdown, PNG dimensions, caller identity and unknown resource attribution')
  const card = {
    ...html,
    height: 360,
    content:
      '<article style="padding:24px 32px;background:#eff6fa;color:#18334d;font:18px/1.6 sans-serif"><b style="color:#137269">山间电台　@ridge</b><div style="margin-top:10px">雨停了，山顶见。 See you at the summit!</div></article>'
  }
  await render(clients.atlas, card, {}, 'post-fixed')
  const short = await render(clients.atlas, auto(card), {}, 'post-auto')
  assert(short.height < 180)
  assert.equal((await render(clients.atlas, auto(card, short.height))).sha256, short.sha256)
  await failure(clients.atlas.render(auto(card, short.height - 1)), 'LIMIT')
  const margin = {
    ...tiny,
    content: '<div style="height:40px;margin:12px 0 17px"></div>'
  }
  assert.equal((await render(clients.notes, auto(margin, 69))).height, 69)
  const long = await render(
    clients.notes,
    {
      ...notes,
      maxHeight: 2048,
      content: ('傍晚，我们从溪边沿着小路折返。'.repeat(9) + '\n\n').repeat(8) + '**End of trail · 行程结束**'
    },
    {},
    'long'
  )
  assert(long.height > warm.height)
  pass('fixed and auto post, inclusive height boundary, margins and wrapped paragraphs')
  const src = /<img [^>]*src="([^"]+)"/.exec(html.content)[1]
  const image = { ...tiny, content: '<img style="display:block;width:96px" src="' + src + '">' }
  assert.equal((await render(clients.notes, auto(image, 96))).height, 96)
  await failure(clients.notes.render(auto(image, 95)), 'LIMIT')
  pass('intrinsic image ratio is known before fitting the viewport')
  for (const [content, code] of [
    ['<div style="height:10px;overflow:hidden"><p>裁剪</p></div>', 'LIMIT'],
    ['<div style="position:fixed">浮层</div>', 'INVALID'],
    ['<div style="height:calc(100vh + 10px)"></div>', 'INVALID'],
    ['<div style="width:400px">过宽</div>', 'LIMIT']
  ])
    await failure(clients.atlas.render({ ...auto(tiny), content }), code)
  await failure(clients.atlas.render({ ...auto(tiny), content: '<p style="font-size:32px;text-indent:-72px;margin:0">CLIPPED START</p>' }), 'LIMIT')
  await failure(clients.atlas.render({ ...auto(tiny), content: '<style>p::before{content:"CUT";position:absolute;left:-36px;top:0}</style><p>visible</p>' }), 'INVALID')
  await drain()
  pass('reject clipped, fixed-position, unstable and wide auto layouts')
  const tasks = []
  const controller = new AbortController()
  tasks.push(render(clients.atlas, article, { priority: 'low' }))
  await until(() => stats().running === 1)
  const queued = failure(clients.notes.render(notes, { signal: controller.signal }), 'CANCELLED')
  tasks.push(render(clients.notes, markdown, { priority: 'high' }))
  await until(() => stats().running === 1 && stats().waiting === 2)
  await failure(clients.atlas.render(tiny), 'BUSY', 'QUEUE_FULL')
  const queue = await read('queued')
  report.queued = queue.tasks.rows
  assert(queue.tasks.rows.some((row) => row.clientId === 'notes' && row.waitReason === 'GLOBAL_CONCURRENCY'))
  controller.abort()
  await Promise.all([...tasks, queued])
  await drain()
  pass('mixed clients share one queue, queued cancellation')
  for (const [content, code] of [
    ['<script>1</script>', 'INVALID'],
    ['<img src="file:///missing">', 'INVALID'],
    ['<img src="http://127.0.0.1:1/">', 'INVALID'],
    ['<meta http-equiv="refresh" content="0;url=https://invalid.test">', 'INVALID'],
    ['<div style="height:999px">long</div>', 'LIMIT'],
    ['<img src="data:image/png;base64,AAAA">', 'INVALID']
  ])
    await failure(clients.atlas.render({ ...tiny, content }), code)
  await failure(clients.notes.render({ ...markdown, content: '长文\n\n'.repeat(120) }), 'LIMIT')
  await drain()
  pass('static policy, corrupt resources, overflow without truncation')
  const cancel = new AbortController()
  const interrupted = failure(clients.notes.render(article, { signal: cancel.signal }), 'CANCELLED')
  await until(() => stats().running === 1)
  await delay(35)
  cancel.abort()
  await interrupted
  report.afterCancel = stats()
  assert.equal(report.afterCancel.draining, 1)
  await drain()
  await failure(clients.atlas.render(html, { timeoutMs: 35 }), 'TIMEOUT')
  await drain()
  pass('active cancellation, Core timeout and drain')
  await empty()
  // Cancel after a cold launch starts, including its profile and any late page.
  const cold = new AbortController()
  const starting = failure(clients.atlas.render(html, { signal: cold.signal }), 'CANCELLED')
  await until(async () => (await readdir(tmp)).some((s) => s.startsWith('media-renderer-')))
  cold.abort()
  await starting
  await drain()
  await empty()
  pass('cancel during browser startup and confirm profile removal')
  const healthy = await render(clients.atlas, tiny)
  await mon.sample((s) => s.roots.length === 1)
  const running = failure(clients.notes.render({ ...article, width: 1000 }), 'PROCESS')
  await until(() => stats().running === 1)
  await delay(45)
  const live = mon.history.at(-1)
  assert.equal(live.roots.length, 1)
  assert.equal(stats().running, 1)
  process.kill(live.roots[0], 'SIGKILL')
  await running
  await drain()
  await empty()
  const recovered = await render(clients.notes, tiny)
  report.recovery = { healthy, recovered }
  pass('kill owned browser during execution, recover next request')
  const interruptedByUnload = failure(clients.atlas.render(html), 'UNAVAILABLE', 'BACKEND_REMOVED')
  await until(() => stats().running === 1)
  await delay(30)
  await remove(r)
  await interruptedByUnload
  await drain()
  await empty()
  r = await plugin()
  await ready()
  pass('unload with work in flight, reload')
  // An executable which exits without speaking the browser protocol.
  const invalidBrowser = await plugin({ executablePath: process.execPath })
  await failure(clients.atlas.render(tiny), 'UNAVAILABLE', 'BACKEND_UNAVAILABLE')
  await drain()
  await empty()
  await remove(invalidBrowser)
  await until(async () => (await snapshots())[0]?.availability === 'unknown')
  pass('failed handshake reaps process and profile')
  await render(clients.atlas, html)
  const begin = Date.now()
  for (let i = 0; i < 24; i++) {
    const result = await render(
      i % 2 ? clients.notes : clients.atlas,
      [article, notes, html, markdown][i % 4]
    )
    await drain()
    await delay(180)
    report.series.push({ ...result, ...(await measure()) })
  }
  const rows = mon.history.filter((s) => s.at >= begin)
  const timings = report.series.map((row) => row.ms).sort((a, b) => a - b)
  const peak = (field) => Math.max(...rows.map((row) => row[field]))
  report.performance = {
    firstMs: first.ms,
    secondMs: warm.ms,
    n: timings.length,
    p50: timings[11],
    p95: timings[22],
    peakHost: peak('host'),
    peakBrowser: peak('browser'),
    peakProcesses: peak('count'),
    peakSum: Math.max(...rows.map((row) => row.browser + row.host)),
    roots: [...new Set(rows.flatMap((row) => row.roots))]
  }
  assert.equal(report.performance.roots.length, 1)
  assert(peak('count') <= 16)
  const mean = (list, key) => list.reduce((n, row) => n + row[key], 0) / list.length
  for (const key of ['host', 'browser']) {
    const growth = mean(report.series.slice(-6), key) - mean(report.series.slice(0, 6), key)
    report.performance[key + 'Delta'] = Math.round(growth)
    assert(growth < 64 * MiB, 'continued RSS growth: ' + key)
  }
  log('performance', report.performance)
  pass('24 mixed renders, one browser, bounded process and RSS samples')
  await empty()
  report.idle = await measure()
  report.settled = stats()
  assert.equal(report.idle.count, 0)
  pass('idle profile and process reclamation')
  const conflict = await plugin({ executablePath: join(dir, 'gone') })
  await until(async () => (await snapshots())[0]?.availability === 'unknown')
  await failure(clients.notes.render(tiny), 'UNAVAILABLE', 'BACKEND_UNAVAILABLE')
  await remove(conflict)
  await until(async () => (await snapshots())[0]?.availability === 'available')
  await render(clients.notes, tiny)
  await drain()
  pass('duplicate ID shadows then restores the original')
  await remove(c)
  await until(() => !clients.notes)
  await empty()
  c = await core({ maxOutputBytes: 1024 })
  await ready()
  await failure(clients.atlas.render(html), 'LIMIT')
  await drain()
  await remove(r)
  await empty()
  await remove(c)
  pass('output byte limit, Core reload and shutdown')
  if (process.platform === 'win32') {
    c = await core({ concurrency: 2 })
    r = await plugin({ idleMs: 0 })
    await ready()
    const since = Date.now()
    const jobs = [render(clients.atlas, article), render(clients.notes, notes)]
    await until(() => stats().running === 2)
    const results = await Promise.all(jobs)
    assert.equal(results[0].sha256, first.sha256)
    assert.equal(results[1].sha256, warm.sha256)
    report.parallel = { results, since, until: Date.now() }
    await drain()
    await empty()
    const abortOne = new AbortController()
    const cancelled = failure(clients.atlas.render(article, { signal: abortOne.signal }), 'CANCELLED')
    const survivor = render(clients.notes, notes)
    await until(() => stats().running === 2)
    await until(async () => (await readdir(tmp)).some((s) => s.startsWith('media-renderer-')))
    abortOne.abort()
    await cancelled
    assert.equal((await survivor).sha256, warm.sha256)
    await drain()
    await empty()
    pass('cancelling one concurrent client preserves the other result')
    await remove(r)
    await remove(c)
    pass('two simultaneous admitted requests, independent results and zero idle time')
  }
  assert.equal(ctx.get('media_core'), undefined)
  report.finalStats = { unloaded: true }
  assert(report.diagnostics.some((event) => event.message.includes('已连接')))
  assert(report.diagnostics.some((event) => event.message.includes('executablePath')))
  log('diagnostics', report.diagnostics)
  report.status = 'PASS'
} finally {
  await ctx.fiber.dispose()
  try {
    await empty()
    report.afterUnload = await measure()
  } finally {
    await mon.close()
    report.tmp = await readdir(tmp)
    if (report.tmp.length) report.status = 'BLOCKED'
    await writeFile(join(dir, 'processes.json'), JSON.stringify(mon.history))
    await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2))
    log('end', {
      dir: report.dir,
      status: report.status,
      checks: report.checks.length,
      remaining: report.tmp,
      afterUnload: report.afterUnload
    })
    assert.deepEqual(report.tmp, [])
  }
}
