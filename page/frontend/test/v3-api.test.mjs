import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 实时连接重连前换票据（v3/src/api.ts live）：游戏站的票据管 2 小时，页面开着快 2 小时又断了线（游戏站发版），
// 以前一直拿过期票据重连（2026-11-11 生产上看到）。fetch、hb.identity、WebSocket 都是假的。
let server
let api
const fetched = []
const fetchLog = []
const sockets = []
let identified = true

before(async () => {
  globalThis.window = { location: { href: 'https://game.test/v3/' } }
  globalThis.__API_BASE__ = '/v3/api/'
  globalThis.hb = { identity: async () => (identified ? { identified: true, token: 'tok' } : { identified: false, reason: 'away' }) }
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/v3/api/', '')
    const method = init.method ?? 'GET'
    fetched.push(`${method} ${path}`)
    fetchLog.push({ method, path, body: init.body, headers: init.headers })
    const data = path === 'nonce' ? { nonce: 'n' } : { ticket: `T${fetched.length}`, uid: 7 }
    return { ok: true, status: 200, json: async () => data }
  }
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = new URL(url)
      sockets.push(this)
    }
    close() {}
  }
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  api = await server.ssrLoadModule('/v3/src/api.ts')
})
after(() => server.close())

const settle = async () => {
  for (let n = 0; n < 10; n++) await new Promise(resolve => setImmediate(resolve))
}

test('实时连接：票据还新就直接连；用了快 2 小时先重新认人换一张；认人失败 5 分钟后再试', async () => {
  const game = new api.GameApi('hb1')
  game.ticket = 'T0'
  game.ticketAt = Date.now() - 60 * 60_000
  let stop = game.live(() => {}, () => {})
  await settle()
  assert.deepEqual(fetched, [])
  assert.equal(sockets.at(-1).url.searchParams.get('ticket'), 'T0')
  stop()

  // 用了 111 分钟：先 nonce、hello，拿新票据连
  game.ticketAt = Date.now() - 111 * 60_000
  stop = game.live(() => {}, () => {})
  await settle()
  assert.deepEqual(fetched, ['GET nonce', 'POST hello'])
  assert.equal(sockets.length, 2)
  assert.equal(sockets.at(-1).url.searchParams.get('ticket'), game.ticket)
  assert.notEqual(game.ticket, 'T0')
  stop()

  // 认不出（不在红包页）：不连，5 分钟后再试
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    fetched.length = 0
    identified = false
    game.ticketAt = Date.now() - 3 * 60 * 60_000
    stop = game.live(() => {}, () => {})
    await settle()
    assert.deepEqual(fetched, ['GET nonce'])
    assert.equal(sockets.length, 2)
    identified = true
    mock.timers.tick(5 * 60_000 - 1)
    await settle()
    assert.equal(sockets.length, 2)
    mock.timers.tick(1)
    await settle()
    assert.equal(sockets.length, 3)
    assert.deepEqual(fetched, ['GET nonce', 'GET nonce', 'POST hello'])
    stop()
  } finally {
    mock.timers.reset()
  }
})

test('游客 hello：POST hello 带 guest/name/guestId，返回票据和 uid 存到实例', async () => {
  fetchLog.length = 0
  const game = new api.GameApi('lobby')
  await game.helloGuest('阿土', 'guest-1')
  const call = fetchLog.find(entry => entry.method === 'POST' && entry.path === 'hello')
  assert.ok(call, 'should POST hello')
  assert.deepEqual(JSON.parse(call.body), { guest: true, guestId: 'guest-1', name: '阿土' })
  assert.equal(call.headers?.authorization, undefined)
  assert.ok(game.ticket)
  assert.equal(game.uid, 7)
})

test('大厅：GET lobby 不用票据，返回三榜', async () => {
  fetchLog.length = 0
  const game = new api.GameApi('lobby-normal')
  const lobby = await game.lobby()
  const call = fetchLog.find(entry => entry.method === 'GET' && entry.path === 'lobby')
  assert.ok(call, 'should GET lobby')
  assert.equal(call.headers?.authorization, undefined)
  assert.ok(lobby)
})

test('window.__API_BASE__ 可以覆盖默认的接口地址', () => {
  globalThis.window.__API_BASE__ = 'https://api.example.test/v3/api/'
  try {
    const game = new api.GameApi('lobby')
    assert.ok(game.url('state').href.startsWith('https://api.example.test/v3/api/'))
  } finally {
    delete globalThis.window.__API_BASE__
  }
})
