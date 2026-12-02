# monitor

從 Pi 外面檢查每個對外服務還活著：Cloudflare Worker `jerrytech-monitor`，cron 每 5 分鐘打一次
`apps/_registry.yaml` 每個 app 的 `monitor` 網址，Pi 斷電、Tunnel 斷線、DB 掛掉時發 Discord。

- **什麼算掛掉**：不是 2xx、10 秒沒回應、連不上。**連續 2 次**（至少 5 分鐘）才通知，Tunnel 重連這種短暫中斷不吵。
- **通知**：掛掉時一則 🔴、恢復時一則 🟢（附中斷多久）；全部服務同時掛掉時多一行「多半是 Pi 或 Tunnel」。
  每天台北 09:00 另發一則每日回報，**沒收到就代表監控本身停了**。發到共用的 `DISCORD_WEBHOOK_URL`。
- **狀態**存在 KV（binding `STATE`，只記失敗中的 app），只在狀態改變時寫入，免費方案的額度用不完。
- **程式**：判斷邏輯在 `src/monitor.js`（測試在 `test/`），`src/index.js` 只負責接 cron、KV、Discord。

## 新服務

在 `apps/_registry.yaml` 那個 app 底下加一行就好：

```yaml
  newapp:
    namespace: newapp
    releaseName: newapp
    monitor: https://newapp.jerrytech.me/readyz
```

merge 到 `main` 時 `.github/workflows/monitor.yaml` 會重新部署 Worker。漏寫 `monitor` 的話，PR 的測試會失敗。

## 部署

`.github/workflows/monitor.yaml`：PR 跑測試＋`wrangler deploy --dry-run`；merge 到 `main`（動到 `monitor/`、
`apps/_registry.yaml` 或這個 workflow）時部署。需要的 Actions secrets：

| secret | 內容 |
|---|---|
| `CLOUDFLARE_WORKERS_TOKEN` | Cloudflare API token，用「Edit Cloudflare Workers」範本建立，限這個帳號 |
| `R2_ACCOUNT_ID` | Cloudflare 帳號 ID（備份已經在用，同一個帳號） |
| `DISCORD_WEBHOOK_URL` | 已經有（部署通知、備份檢查共用）；每次部署會同步成 Worker 的 secret |

KV namespace 不用手動建：wrangler 第一次部署時自動建立（名稱以 `jerrytech-monitor` 開頭），之後的部署沿用同一個。

## 本機測試

```sh
cd monitor
npm ci
npm test
# 跑一次真的檢查（打正式站），Discord 指到本機假的 webhook：
npx wrangler dev --test-scheduled --var DISCORD_WEBHOOK_URL:http://127.0.0.1:8799/hook
curl 'http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*&format=json'
# 指定時間（毫秒）可以觸發每日回報那一輪：加 &time=$(node -e 'console.log(Date.parse("2026-12-03T01:00:00Z"))')
```

看正式環境每一輪的結果：Cloudflare dashboard → Workers → `jerrytech-monitor` → Logs，或 `npx wrangler tail jerrytech-monitor`。
