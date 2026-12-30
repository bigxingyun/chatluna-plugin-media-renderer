import type { HTTPRequest, Page } from 'puppeteer-core'
import { Failure, heightLimit, MiB, type Request } from './contract.js'
import type { Prepared } from './document.js'

// Runs in DevTools, not in the caller's markup. Decode resources only on pass one.
// A document's scrollHeight has a viewport floor, so use the body's box for
// intrinsic height and only add scroll overflow that exceeds that floor.
async function measure(images: string[] | null, auto: boolean) {
  if (images) {
    const nodes = Array.from(document.images)
    if (nodes.length !== images.length) return null
    const decoded = await Promise.all(
      nodes.map(async (img, i) => {
        const [meta, data] = images[i].split(',')
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
        img.src = URL.createObjectURL(new Blob([bytes], { type: meta.slice(5, -7) }))
        return img.decode().then(
          () => img.naturalWidth > 0,
          () => false
        )
      })
    )
    if (decoded.includes(false)) return null
  }
  const root = document.documentElement,
    body = document.body
  // Flush pending style changes before waiting for the fonts used by this viewport.
  void body.offsetHeight
  await document.fonts.ready
  let width = Math.max(root.scrollWidth, body.scrollWidth)
  if (!auto) return { width, height: Math.max(root.scrollHeight, body.scrollHeight) }
  let bottom = body.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(body).marginBottom) || 0)
  for (const el of [body, ...Array.from(body.querySelectorAll('*'))]) {
    if (!(el instanceof HTMLElement || el instanceof SVGSVGElement)) continue
    const style = getComputedStyle(el)
    if (style.display === 'none') continue
    if (style.position === 'fixed' || style.position === 'sticky') return { invalid: true } as const
    // Generated boxes have no DOM rectangle. Out-of-flow or shifted pseudo
    // elements cannot be measured reliably; fixed canvases remain supported.
    for (const side of ['::before', '::after']) {
      const generated = getComputedStyle(el, side)
      if (
        generated.display !== 'none' &&
        generated.visibility === 'visible' &&
        generated.content !== 'none' &&
        generated.content !== 'normal' &&
        (generated.position !== 'static' ||
          generated.transform !== 'none' ||
          (generated.translate && generated.translate !== 'none') ||
          (generated.rotate && generated.rotate !== 'none') ||
          (generated.scale && generated.scale !== 'none') ||
          [generated.marginLeft, generated.marginTop, generated.marginRight, generated.marginBottom, generated.textIndent]
            .some(value => parseFloat(value) < 0))
      ) return { invalid: true } as const
    }
    if (
      el instanceof HTMLElement &&
      ((style.overflowY !== 'visible' && el.scrollHeight > el.clientHeight) ||
        (style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth))
    )
      return { clipped: true } as const
    const rect = el.getBoundingClientRect()
    if (rect.top < -0.01 || rect.left < -0.01) return { clipped: true } as const
    bottom = Math.max(bottom, rect.bottom)
    width = Math.max(width, Math.ceil(rect.right))
  }
  // A block rectangle does not include a negatively indented text line.
  // Measure each rendered text fragment, including wrapped inline runs.
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.textContent?.trim() || !text.parentElement) continue
    const visibility = getComputedStyle(text.parentElement).visibility
    if (visibility !== 'visible') continue
    range.selectNodeContents(text)
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue
      if (rect.top < -0.01 || rect.left < -0.01) return { clipped: true } as const
      bottom = Math.max(bottom, rect.bottom)
      width = Math.max(width, Math.ceil(rect.right))
    }
  }
  const height = Math.ceil(Math.max(16, bottom, root.scrollHeight > innerHeight ? root.scrollHeight : 0))
  return { width, height }
}

export async function capture(page: Page, request: Request, doc: Prepared, signal: AbortSignal) {
  const { width } = request
  const auto = request.height === 'auto'
  const limit = heightLimit(request)
  let height = auto ? 16 : limit
  page.setDefaultTimeout(5000)
  await page.setJavaScriptEnabled(false)
  await page.setBypassServiceWorker(true)
  await page.setCacheEnabled(false)
  await page.setOfflineMode(true)
  await page.setRequestInterception(true)
  const block = (req: HTTPRequest) => {
    const action =
      req.url().startsWith('blob:') && req.resourceType() === 'image' ? req.continue() : req.abort()
    void action.catch(() => {})
  }
  page.on('request', block)
  try {
    for (let pass = 0; pass < 3; pass++) {
      signal.throwIfAborted()
      await page.setViewport({ width, height, deviceScaleFactor: 1 })
      signal.throwIfAborted()
      if (pass === 0) await page.setContent(doc.html, { waitUntil: 'domcontentloaded' })
      const layout = await page.evaluate(measure, pass === 0 ? doc.images : null, auto)
      signal.throwIfAborted()
      if (!layout) throw new Failure('INVALID', '内嵌图片损坏')
      if (layout.invalid) throw new Failure('INVALID', '自动高度不支持固定、粘性定位或无法可靠测量的定位伪元素')
      if (layout.clipped) throw new Failure('LIMIT', '自动高度检测到裁剪或局部滚动，请展开内容')
      if (layout.width > width || layout.height > limit)
        throw new Failure(
          'LIMIT',
          '内容超出画布，至少需要 ' + layout.width + ' × ' + layout.height + ' 像素，请调整尺寸或拆分内容'
        )
      if (!auto || layout.height === height) break
      if (pass === 2) throw new Failure('INVALID', '布局随视口高度变化，三次测量未收敛，请使用固定高度')
      height = layout.height
    }
    signal.throwIfAborted()
    const bytes = await page.screenshot({
      type: 'png',
      captureBeyondViewport: false,
      omitBackground: false
    })
    if (bytes.byteLength > 32 * MiB) throw new Failure('LIMIT', '图片超过 32 MiB')
    return { bytes, width, height, format: 'png' as const }
  } finally {
    page.off('request', block)
  }
}
