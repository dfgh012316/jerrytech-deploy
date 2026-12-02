import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { THRESHOLD, check, messages, next, parseTargets } from '../src/monitor.js'

const t0 = '2026-12-02T01:15:00.000Z' // 台北 09:15
const t1 = '2026-12-02T01:20:00.000Z'
const t2 = '2026-12-02T01:25:00.000Z'
const t3 = '2026-12-02T01:50:00.000Z'
const targets = [
  { app: 'a', url: 'https://a.example/readyz' },
  { app: 'b', url: 'https://b.example/readyz' },
]
const ok = (app) => ({ app, url: `https://${app}.example/readyz`, ok: true, reason: 'HTTP 200' })
const bad = (app) => ({ app, url: `https://${app}.example/readyz`, ok: false, reason: 'HTTP 530' })

test('apps/_registry.yaml 每個 app 都有 monitor', () => {
  const text = readFileSync(new URL('../../apps/_registry.yaml', import.meta.url), 'utf8')
  const got = parseTargets(text)
  assert.ok(got.length > 0)
  for (const t of got) assert.match(t.url, /^https:\/\//, t.app)
})

test('漏寫 monitor 的 app 會被擋下', () => {
  assert.throws(() => parseTargets('apps:\n  x:\n    namespace: x\n'), /x 沒有 monitor/)
  assert.throws(() => parseTargets('apps:\n  x:\n    monitor: http://x/readyz\n'), /x 沒有 monitor/)
})

test('第一次失敗不通知，連續失敗到門檻才通知一次', () => {
  const r1 = next({}, [bad('a'), ok('b')], t0)
  assert.deepEqual(r1.down, [])
  assert.deepEqual(r1.state, { a: { fails: 1, since: t0 } })

  const r2 = next(r1.state, [bad('a'), ok('b')], t1)
  assert.equal(THRESHOLD, 2)
  assert.deepEqual(r2.down.map((d) => [d.app, d.since]), [['a', t0]])
  assert.deepEqual(r2.state, { a: { fails: 2, since: t0 } })

  // 還沒恢復：不再通知，狀態也不變（KV 不必寫）
  const r3 = next(r2.state, [bad('a'), ok('b')], t2)
  assert.deepEqual(r3.down, [])
  assert.deepEqual(r3.state, r2.state)
})

test('通知過的恢復時發一次；沒到門檻就恢復的不通知', () => {
  const up = next({ a: { fails: 2, since: t0 } }, [ok('a'), ok('b')], t3)
  assert.deepEqual(up.up.map((u) => [u.app, u.since]), [['a', t0]])
  assert.deepEqual(up.state, {})

  const blip = next({ a: { fails: 1, since: t0 } }, [ok('a'), ok('b')], t1)
  assert.deepEqual(blip.up, [])
  assert.deepEqual(blip.state, {})
})

test('從 registry 拿掉的 app 不留在狀態裡', () => {
  const r = next({ gone: { fails: 2, since: t0 } }, [ok('a')], t1)
  assert.deepEqual(r.state, {})
  assert.deepEqual(r.up, [])
})

test('訊息：掛掉、全部掛掉、恢復', () => {
  const allDown = next({ a: { fails: 1, since: t0 }, b: { fails: 1, since: t0 } }, [bad('a'), bad('b')], t1)
  assert.deepEqual(messages(allDown, targets, t1, false), [
    '🔴 a 連不上：HTTP 530（從 12/02 09:15 的檢查開始）<https://a.example/readyz>',
    '🔴 b 連不上：HTTP 530（從 12/02 09:15 的檢查開始）<https://b.example/readyz>',
    '全部服務都連不上，多半是 Pi 或 Cloudflare Tunnel 出了問題',
  ])

  const oneDown = next({ a: { fails: 1, since: t0 } }, [bad('a'), ok('b')], t1)
  assert.equal(messages(oneDown, targets, t1, false).length, 1)

  const back = next({ a: { fails: 2, since: t0 } }, [ok('a'), ok('b')], t3)
  assert.deepEqual(messages(back, targets, t3, false), ['🟢 a 恢復了（從 12/02 09:15 起連不上，約 35 分鐘）'])

  assert.deepEqual(messages(next({}, [ok('a'), ok('b')], t1), targets, t1, false), [])
})

test('每日回報', () => {
  assert.deepEqual(messages(next({}, [ok('a'), ok('b')], t1), targets, t1, true), [
    '🟢 每日回報：2 個服務都正常（a、b）',
  ])
  const r = next({ a: { fails: 2, since: t0 } }, [bad('a'), ok('b')], t1)
  assert.deepEqual(messages(r, targets, t1, true), ['🔴 每日回報：a 連不上；其他 1 個正常'])
})

test('check：200 才算正常，錯誤碼、逾時、連線失敗都算失敗', async () => {
  const t = targets[0]
  const respond = (status) => async () => new Response('x', { status })
  assert.deepEqual(await check(t, respond(200)), { ...t, ok: true, reason: 'HTTP 200' })
  assert.deepEqual(await check(t, respond(530)), { ...t, ok: false, reason: 'HTTP 530' })

  const timeout = async () => {
    throw new DOMException('timed out', 'TimeoutError')
  }
  assert.deepEqual(await check(t, timeout), { ...t, ok: false, reason: '10 秒沒有回應' })

  const refused = async () => {
    throw new TypeError('fetch failed')
  }
  assert.deepEqual(await check(t, refused), { ...t, ok: false, reason: '連線失敗：fetch failed' })
})
