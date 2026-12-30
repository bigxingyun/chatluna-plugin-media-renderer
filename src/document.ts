import MarkdownIt from 'markdown-it'
import { parse, serialize, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { imageSize } from 'image-size'
import { Failure, MiB, validate, type Request } from './contract.js'

const markdown = new MarkdownIt({ html: false, breaks: true, maxNesting: 24 })
const tags = new Set(
  (
    'html head title meta style body main section article header footer nav aside div span ' +
    'address h1 h2 h3 h4 h5 h6 p pre code kbd samp var br wbr hr ul ol li dl dt dd blockquote cite q ' +
    'strong em b i u s small mark ins del sub sup ruby rt rp bdi bdo abbr time data details summary ' +
    'figure figcaption img a table caption col colgroup thead tbody tfoot tr th td ' +
    'svg g defs path rect circle ellipse line polyline polygon text tspan desc lineargradient radialgradient ' +
    'stop clippath'
  ).split(' ')
)
const policy =
  "default-src 'none'; style-src 'unsafe-inline'; img-src blob:; base-uri 'none'; form-action 'none'; object-src 'none'"
const base =
  'html{background:white;color:#182733;font-family:"Noto Sans CJK SC","Microsoft YaHei","PingFang SC",sans-serif}body{margin:0}*,*::before,*::after{animation:none!important;transition:none!important}'
function typography(size: number) {
  return (
    'body{box-sizing:border-box;padding:1.6em 2em;font-size:' +
    size +
    'px;line-height:1.75;overflow-wrap:anywhere}' +
    'body>:first-child{margin-top:0}body>:last-child{margin-bottom:0}h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.35em 0 .55em;color:#142e40}' +
    'h1{font-size:1.8em;letter-spacing:.015em}h2{font-size:1.36em}h3{font-size:1.14em}p,ul,ol,pre,blockquote,table{margin:.8em 0}' +
    'ul,ol{padding-left:1.6em}li::marker,a{color:#087c73}blockquote{border-left:.22em solid #15988a;background:#eff8f6;padding:.22em 1em;color:#315a5c}' +
    'blockquote p{margin:.35em 0}table{border-collapse:collapse;width:100%}th,td{padding:.38em .8em;border:1px solid #cfdde1;text-align:left}th{background:#edf4f5}' +
    'tr:nth-child(even){background:#f7fafb}code{font: .92em/1.55 Consolas,"Noto Sans Mono CJK SC",monospace;background:#eaf1f3;padding:.12em .28em;border-radius:4px}' +
    'pre{background:#172e40;color:#e8f5f3;padding:.9em 1.15em;border-radius:8px;white-space:pre-wrap}pre code{padding:0;background:none}img{max-width:100%}hr{border:0;border-top:1px solid #ccdadd}'
  )
}
function reject(): never {
  throw new Failure('INVALID', '仅支持静态排版、内联 CSS、静态 SVG 和内嵌 PNG/JPEG')
}

function checkStyle(value: string) {
  // Reject fetching CSS syntax. The browser policy also covers CSS escapes and parser differences.
  if (/@import|@font-face|image-set\s*\(|url\s*\(\s*(?![\s"']*#)/i.test(value)) reject()
}
function raster(value: string) {
  const match = /^data:image\/(png|jpeg);base64,([a-z\d+/]+={0,2})$/i.exec(value)
  if (!match) reject()
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.toString('base64') !== match[2]) reject()
  let size
  try {
    size = imageSize(bytes)
  } catch {
    reject()
  }
  if (
    size.type !== (match[1].toLowerCase() === 'jpeg' ? 'jpg' : 'png') ||
    !size.width ||
    !size.height ||
    (size.type === 'png' && bytes.includes(Buffer.from('acTL')))
  )
    reject()
  if (Math.max(size.width, size.height) > 4096) throw new Failure('LIMIT', '内嵌图片单边超过 4096')
  return { pixels: size.width * size.height, bytes: bytes.length }
}

export interface Prepared {
  html: string
  images: string[]
}
export function prepare(request: Request, fontSize: number): Prepared {
  validate(request)
  const md = request.contentType === 'markdown'
  const source = md ? markdown.render(request.content) : request.content
  if (Buffer.byteLength(source) > MiB) throw new Failure('LIMIT', '展开内容超过 1 MiB')
  const doc = parse(source, { scriptingEnabled: false })
  let count = 0,
    pixels = 0,
    bytes = 0
  const images: string[] = []
  function visit(node: Tree.Node, depth: number) {
    if (++count > 6000 || depth > 64) throw new Failure('LIMIT', '文档节点数量或嵌套深度超限')
    if ('tagName' in node) {
      const tag = node.tagName.toLowerCase()
      if (!tags.has(tag)) reject()
      if (tag === 'style') {
        if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') reject()
        checkStyle(serialize(node))
      }
      if (tag === 'meta' && node.attrs.some((a) => a.name === 'http-equiv')) reject()
      if (node.attrs.length > 48) throw new Failure('LIMIT', '节点属性过多')
      if (tag === 'img') {
        const src = node.attrs.find((a) => a.name === 'src')?.value
        if (!src) reject()
        const info = raster(src)
        pixels += info.pixels
        bytes += info.bytes
        if (images.length >= 16 || pixels > 4 * MiB || bytes > 256 * 1024)
          throw new Failure('LIMIT', '内嵌图片累计数量、字节或像素超限')
        images.push(src)
      }
      node.attrs = node.attrs.filter(({ name, value, prefix }) => {
        name = name.toLowerCase()
        if (
          name.startsWith('on') ||
          ['srcset', 'ping', 'background', 'action', 'formaction', 'srcdoc', 'autofocus', 'is'].includes(name)
        )
          reject()
        if (name === 'src') {
          if (tag !== 'img') reject()
          return false
        }
        if (name === 'name') return false
        if (name === 'href') {
          if (tag !== 'a') reject()
          return false
        }
        if (prefix && prefix !== 'xmlns') reject()
        if (name === 'style' || /url\s*\(/i.test(value)) checkStyle(value)
        return !(tag === 'img' && ['loading', 'decoding'].includes(name))
      })
    }
    if ('childNodes' in node) for (const child of node.childNodes) visit(child, depth + 1)
  }
  visit(doc, 0)
  // Contain top/bottom margins and floats in the measured body.
  const css =
    base + (request.height === 'auto' ? 'body{display:flow-root}' : '') + (md ? typography(fontSize) : '')
  // Install the policy before any caller-controlled markup, even attributes on <html>.
  const root = doc.childNodes.find(
    (node): node is Tree.Element => 'tagName' in node && node.tagName === 'html'
  )!
  const head = root.childNodes.find(
    (node): node is Tree.Element => 'tagName' in node && node.tagName === 'head'
  )!
  const body = root.childNodes.find(
    (node): node is Tree.Element => 'tagName' in node && node.tagName === 'body'
  )!
  const html =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '"><style>' +
    css +
    '</style>' +
    serialize(head) +
    '</head>' +
    serializeOuter(body) +
    '</html>'
  return { html, images }
}
