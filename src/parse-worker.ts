import { parentPort } from 'node:worker_threads'
import { prepare } from './document.js'
import { Failure } from './contract.js'

parentPort!.on('message', ({ request, fontSize }) => {
  try {
    parentPort!.postMessage({ value: prepare(request, fontSize) })
  } catch (e) {
    const error = e instanceof Failure ? e : new Failure('INVALID', '无法解析渲染内容')
    parentPort!.postMessage({ code: error.code, message: error.message })
  }
})
