import { Worker } from 'node:worker_threads'
import { Failure, validate, type Request } from './contract.js'
import type { Prepared } from './document.js'

// Retain at most one idle parser, never a request or a result. Concurrent jobs
// have exclusive workers and never wait for another parser to become available.
export class InputParser {
  private spare?: Worker
  private stopping = new Set<Promise<number>>()

  private create() {
    const worker = new Worker(new URL('./parse-worker.js', import.meta.url), {
      resourceLimits: {
        maxOldGenerationSizeMb: 48,
        maxYoungGenerationSizeMb: 8,
        stackSizeMb: 3
      },
      execArgv: []
    })
    const forget = () => {
      if (worker === this.spare) this.spare = undefined
    }
    worker.once('error', forget)
    worker.once('exit', forget)
    return worker
  }

  private async stop(worker: Worker) {
    const work = worker.terminate()
    this.stopping.add(work)
    try {
      await work
    } finally {
      this.stopping.delete(work)
    }
  }

  async clear() {
    const worker = this.spare
    this.spare = undefined
    if (worker) await this.stop(worker)
    await Promise.all(this.stopping)
  }

  async parse(request: Request, fontSize: number, signal: AbortSignal) {
    signal.throwIfAborted()
    validate(request)
    const worker = this.spare ?? this.create()
    this.spare = undefined
    worker.ref()
    const done = Promise.withResolvers<Prepared>()
    const cancel = () => done.reject(signal.reason)
    const fail = () => done.reject(new Failure('PROCESS', '解析工作线程异常退出'))
    const receive = (data: { value: Prepared } | Pick<Failure, 'code' | 'message'>) => {
      if ('value' in data) done.resolve(data.value)
      else done.reject(new Failure(data.code, data.message))
    }
    signal.addEventListener('abort', cancel, { once: true })
    worker.once('message', receive)
    worker.once('error', fail)
    worker.once('exit', fail)
    const timer = setTimeout(() => done.reject(new Failure('TIMEOUT', '解析内容超时')), 3000)
    let success = false
    try {
      worker.postMessage({ request, fontSize })
      const value = await done.promise
      success = true
      return value
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      worker.off('message', receive)
      worker.off('error', fail)
      worker.off('exit', fail)
      if (success && !signal.aborted && !this.spare && worker.threadId !== -1) {
        this.spare = worker
        worker.unref()
      } else await this.stop(worker)
    }
  }
}
