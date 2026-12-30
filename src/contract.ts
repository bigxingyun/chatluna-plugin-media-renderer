// Structural subset of the optional Media Core peer.
export type Request = Readonly<
  ({ height: number; maxHeight?: never } | { height: 'auto'; maxHeight: number }) & {
    op: 'render'
    content: string
    contentType: 'html' | 'markdown'
    width: number
    format?: 'png'
    backend?: string
  }
>
export function heightLimit(request: Request) {
  return request.height === 'auto' ? request.maxHeight : request.height
}
export interface Settings {
  executablePath: string
  idleMs: number
  timeoutMs: number
  markdownFontSize: number
}
export type Warn = (message: string) => void
export type Code = 'INVALID' | 'LIMIT' | 'PROCESS' | 'UNAVAILABLE' | 'CLOSED' | 'TIMEOUT' | 'BUSY'
export class Failure extends Error {
  constructor(
    readonly code: Code,
    message: string
  ) {
    super(message)
  }
}
export const MiB = 1024 * 1024
export function validate(request: Request) {
  const { width, content, contentType } = request
  const height = heightLimit(request)
  if (
    (request.height !== 'auto' && request.maxHeight !== undefined) ||
    ![width, height].every((n) => Number.isSafeInteger(n) && n >= 16) ||
    !['html', 'markdown'].includes(contentType) ||
    typeof content !== 'string' ||
    !content.trim()
  ) {
    throw new Failure('INVALID', '内容或画布尺寸无效')
  }
  if (Math.max(width, height) > 4096 || width * height > 8 * MiB)
    throw new Failure('LIMIT', '画布超过 4096 单边或 8388608 像素')
  if (Buffer.byteLength(content) > (contentType === 'markdown' ? 128 : 512) * 1024)
    throw new Failure('LIMIT', 'Markdown 超过 128 KiB 或 HTML 超过 512 KiB')
}
export async function bounded<T>(work: Promise<T>, ms: number, message: string) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Failure('TIMEOUT', message)), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
