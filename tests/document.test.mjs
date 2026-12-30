import test from 'node:test'
import assert from 'node:assert/strict'
import { prepare } from '../lib/document.js'
import { InputParser } from '../lib/prepare.js'
import { html, markdown, tiny } from './samples.mjs'

const doc = (content, kind = 'html') => prepare({ ...tiny, content, contentType: kind }, 18)
const bad = (content, code = 'INVALID') => assert.throws(() => doc(content), { code })
const raster = html.content.match(/data:image\/png;base64,[^"]+/)[0]

test('Markdown headings, tables, emphasis, lists, quotes, links and fenced code', () => {
  const { html } = prepare(markdown, 21)
  for (const tag of ['h1', 'table', 'strong', 'ul', 'blockquote', 'em', 'a', 'pre', 'code'])
    assert(html.includes('<' + tag + '>'))
  assert.match(html, /font-size:21px/)
  assert(!html.includes('href='))
  assert.match(html, /lang="zh-CN"/)
})
test('Markdown escapes raw HTML and rejects remote images', () => {
  const { html } = doc('<script>window.x=1</script>', 'markdown')
  assert.match(html, /&lt;script&gt;/)
  assert.throws(() => doc('![bad](https://example.invalid/x.png)', 'markdown'), { code: 'INVALID' })
})
test('static SVG, CSS, inline PNG, first-party CSP before user markup', () => {
  const out = prepare(html, 18)
  assert.equal(out.images[0], raster)
  assert(!out.html.includes('data:image/'))
  assert.match(out.html, /url\(#shade\)/)
  assert(out.html.indexOf('Content-Security-Policy') < out.html.indexOf('box-sizing'))
  assert(out.html.includes("default-src 'none'"))
})
for (const [label, source] of Object.entries({
  script: '<script>1</script>',
  event: '<i onmouseover="1">a</i>',
  iframe: '<iframe srcdoc="x">',
  meta: '<meta http-equiv="REFRESH">',
  base: '<base href="https://example.invalid">',
  file: '<img src=file:///example>',
  loopback: '<img src=http://127.0.0.1/>',
  private: '<img src=http://192.168.1.1/>',
  srcset: '<img srcset="x 2x">',
  css: '<style>i{background:url(https://example.invalid)}</style>',
  imports: '<style>@import "file:///tmp/a"</style>',
  font: '<style>@font-face{src:local(Arial)}</style>',
  object: '<object data="x">',
  svg: '<svg><foreignObject></foreignObject></svg>',
  svgLink: '<svg><use href="#x"/></svg>',
  animation: '<svg><animate attributeName="x"/></svg>',
  form: '<form action="/"></form>',
  badRaster: '<img src="data:image/png;base64,AAAA">',
  fakeMime: '<img src="' + raster.replace('image/png', 'image/jpeg') + '">',
  svgData: '<img src="data:image/svg+xml;base64,AAAA">',
  empty: '   '
}))
  test('reject ' + label, () => bad(source))
test('bound cumulative images and decoded dimensions before launch', () => {
  bad(('<img src="' + raster + '">').repeat(17), 'LIMIT')
  const bytes = Buffer.from(raster.split(',')[1], 'base64')
  bytes.writeUInt32BE(4097, 16)
  bad('<img src="data:image/png;base64,' + bytes.toString('base64') + '">', 'LIMIT')
})
test('UTF-8 bytes, dimensions, markup complexity and depth', () => {
  bad('中'.repeat(175000), 'LIMIT')
  assert.throws(() => doc('中'.repeat(45000), 'markdown'), { code: 'LIMIT' })
  bad('<div>'.repeat(70), 'LIMIT')
  bad('<br>'.repeat(6100), 'LIMIT')
  for (const [width, height] of [
    [4097, 20],
    [3000, 3000],
    [1, 1],
    [16.5, 32]
  ])
    assert.throws(() => prepare({ ...tiny, width, height }, 18))
})
test('cancel parsing and collect the worker before task completion', async (t) => {
  const parser = new InputParser()
  t.after(() => parser.clear())
  const parseInput = parser.parse.bind(parser)
  const ctl = new AbortController()
  const task = parseInput(markdown, 18, ctl.signal)
  ctl.abort()
  await assert.rejects(task, { name: 'AbortError' })
  assert((await parseInput(tiny, 18, new AbortController().signal)).html.includes('重复'))
})
