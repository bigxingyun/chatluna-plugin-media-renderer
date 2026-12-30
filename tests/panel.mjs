import assert from 'node:assert/strict'
import { randomUUID, randomInt } from 'node:crypto'

// Read the same authenticated snapshot as the management panel. No private
// access to Core's queue, backend registry internals or browser handles.
export async function panel(ctx, mount, load) {
  const token = randomUUID()
  const port = randomInt(22100, 35100)
  await mount((await load('@cordisjs/plugin-timer')).default)
  await mount((await load('@cordisjs/plugin-server')).default, {
    host: '127.0.0.1',
    port,
    maxPort: port + 10
  })
  await mount(await load('@chatluna/server'), { token })
  await mount((await load('@chatluna/permission')).default, {
    authority: 2,
    askTimeout: 180,
    rules: [],
    inherits: {}
  })
  await mount((await load('@chatluna/ui-server')).default, {
    open: false,
    devMode: false,
    serviceWorker: false
  })
  const base = 'http://127.0.0.1:' + ctx.get('server').port
  async function post(path, body, credential) {
    const headers = { 'content-type': 'application/json' }
    if (credential) headers.authorization = 'Bearer ' + credential
    const response = await fetch(base + '/api/' + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const result = await post('auth/login', { token })
  const credential = result.data?.session ?? result.session
  assert(credential)
  return async function connect() {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/webui/socket')
    const timer = setTimeout(() => socket.close(), 5000)
    try {
      const access = await new Promise((resolve, reject) => {
        socket.onopen = () => {
          socket.send(JSON.stringify({ type: 'auth', credential }))
          socket.send(JSON.stringify({ type: 'sub', id: 'renderer', key: 'media.access', params: {} }))
        }
        socket.onmessage = (event) => {
          const msg = JSON.parse(event.data)
          if (msg.type === 'state') resolve(msg.value)
        }
        socket.onclose = () => reject(Error('media.access unavailable'))
      })
      assert(access.allowed)
      return async (filter = 'history') => {
        const report = await post(
          'action/media.snapshot',
          { epoch: access.epoch, filter, page: 1, pluginsPage: 1 },
          credential
        )
        assert(report.ok, report.code)
        return report.data
      }
    } finally {
      clearTimeout(timer)
      socket.close()
    }
  }
}
