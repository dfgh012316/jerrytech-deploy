// 對外服務的監控：cron 每 5 分鐘（wrangler.jsonc）從 Cloudflare 打一次每個 app 的健康檢查，連續失敗發 Discord、
// 恢復時再發一次；台北 09:00 那一輪另外發每日回報。檢查哪些網址看 apps/_registry.yaml 的 monitor。
import registry from '../../apps/_registry.yaml'
import { check, messages, next, parseTargets } from './monitor.js'

export default {
  async scheduled(event, env) {
    const targets = parseTargets(registry)
    const results = await Promise.all(targets.map((t) => check(t)))
    const at = new Date(event.scheduledTime)
    const now = at.toISOString()
    const prev = (await env.STATE.get('state', 'json')) ?? {}
    const change = next(prev, results, now)
    const daily = at.getUTCHours() === 1 && at.getUTCMinutes() === 0
    const lines = messages(change, targets, now, daily)
    console.log(JSON.stringify({ results, state: change.state }))
    // 先通知再存狀態：通知失敗時這一輪丟錯、狀態不變，下一輪會再判斷一次並重發。
    if (lines.length) await notify(env.DISCORD_WEBHOOK_URL, lines.join('\n'))
    if (JSON.stringify(change.state) !== JSON.stringify(prev)) await env.STATE.put('state', JSON.stringify(change.state))
  },
}

async function notify(url, content) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  })
  if (!res.ok) throw new Error(`Discord 回 HTTP ${res.status}`)
}
