// 監控的判斷邏輯：不碰 Cloudflare 的 API，Worker（index.js）和測試共用。
import { parse } from 'yaml'

// 連續幾次檢查失敗才算掛掉（cron 每 5 分鐘一次 → 至少連不上 5 分鐘才通知，Tunnel 重連這種短暫中斷不會吵）。
export const THRESHOLD = 2
export const TIMEOUT_MS = 10_000

// apps/_registry.yaml → [{ app, url }]。每個 app 都要有 monitor；這裡丟錯，測試就會擋下漏寫的 PR。
export function parseTargets(text) {
  const apps = parse(text)?.apps
  if (!apps || !Object.keys(apps).length) throw new Error('apps/_registry.yaml 裡沒有任何 app')
  return Object.entries(apps).map(([app, v]) => {
    const url = v?.monitor
    if (typeof url !== 'string' || !url.startsWith('https://')) {
      throw new Error(`apps/_registry.yaml 的 ${app} 沒有 monitor（從外面打的健康檢查網址，https://…）`)
    }
    return { app, url }
  })
}

export async function check({ app, url }, fetchFn = fetch) {
  try {
    const res = await fetchFn(url, {
      headers: { 'user-agent': 'jerrytech-monitor' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    await res.body?.cancel()
    return { app, url, ok: res.ok, reason: `HTTP ${res.status}` }
  } catch (e) {
    const reason = e?.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000} 秒沒有回應` : `連線失敗：${e?.message ?? e}`
    return { app, url, ok: false, reason }
  }
}

// 上一輪的狀態 + 這一輪的結果 → 新狀態與要通知的變化。
// 狀態只記失敗中的 app：{ fails, since }，fails 到 THRESHOLD 就不再加，長時間停擺時 KV 不會每輪都寫。
// 不在這一輪 targets 裡的 app（從 registry 拿掉的）自然被丟掉。
export function next(prev, results, now) {
  const state = {}
  const down = []
  const up = []
  for (const r of results) {
    const p = prev[r.app]
    if (r.ok) {
      if (p?.fails >= THRESHOLD) up.push({ ...r, since: p.since })
      continue
    }
    const fails = Math.min((p?.fails ?? 0) + 1, THRESHOLD)
    const since = p?.since ?? now
    state[r.app] = { fails, since }
    if (fails === THRESHOLD && !(p?.fails >= THRESHOLD)) down.push({ ...r, since })
  }
  return { state, down, up }
}

// Discord 訊息的每一行。daily：每天一則回報（沒收到就代表監控本身停了）。
export function messages({ state, down, up }, targets, now, daily) {
  const lines = []
  for (const d of down) lines.push(`🔴 ${d.app} 連不上：${d.reason}（從 ${clock(d.since)} 的檢查開始）<${d.url}>`)
  if (down.length && targets.every((t) => state[t.app]?.fails >= THRESHOLD)) {
    lines.push('全部服務都連不上，多半是 Pi 或 Cloudflare Tunnel 出了問題')
  }
  for (const u of up) lines.push(`🟢 ${u.app} 恢復了（從 ${clock(u.since)} 起連不上，約 ${minutes(u.since, now)} 分鐘）`)
  if (daily) {
    const bad = targets.filter((t) => state[t.app]?.fails >= THRESHOLD).map((t) => t.app)
    lines.push(
      bad.length
        ? `🔴 每日回報：${bad.join('、')} 連不上；其他 ${targets.length - bad.length} 個正常`
        : `🟢 每日回報：${targets.length} 個服務都正常（${targets.map((t) => t.app).join('、')}）`,
    )
  }
  return lines
}

// 台北時間 MM/DD HH:mm。自己組字串：toLocaleString 的空白字元隨 ICU 版本不同（GitHub 的 Node 與本機就不一樣）。
function clock(iso) {
  const t = new Date(new Date(iso).getTime() + 8 * 3_600_000) // 台北 UTC+8，沒有日光節約
  const p = (n) => String(n).padStart(2, '0')
  return `${p(t.getUTCMonth() + 1)}/${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`
}

function minutes(from, to) {
  return Math.round((new Date(to) - new Date(from)) / 60_000)
}
