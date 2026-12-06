# Secrets backup

每天台北 03:30 把叢集裡手動建立的 Secret 匯出成一個 JSON（`kind: List`），上傳到跟 postgres-backup 同一個 R2 bucket：
`<bucket>/k3s-secrets/<UTC 時間戳>/secrets.json`，保留 7 天。重建叢集時（SD 卡壞掉、換新的 Pi、搬到別台機器）一次 `kubectl apply` 回去。

叢集裡其他東西都重建得回來：chart、values、bootstrap manifest 在 git 裡，資料庫有 postgres-backup。只有 `kubectl create secret`
手動建立的 Secret 不在任何地方，這就是它要補的缺口。

## 備份哪些

`kubectl get secrets -A`，排除：

| 排除 | 原因 |
|---|---|
| `kube-system` 整個 namespace | k3s 自己的憑證與節點密碼，重建時 k3s 會重新產生 |
| type `helm.sh/release.v1` | helm 的 release 紀錄。重建後部署流程會 `helm upgrade --install` 重新安裝 |
| type `kubernetes.io/service-account-token` | Kubernetes 自動產生 |
| `actions-runner/runner-pat` | GitHub PAT，權限可能涵蓋這個帳號的所有 repo。重建時照 [actions-runner](../actions-runner/README.md) 到 GitHub 重發一把 |

每個 Secret 只留 `type`、`data`、`immutable`、name、namespace、labels、annotations（拿掉 `last-applied-configuration`）；
`uid`、`resourceVersion` 這類欄位留著的話，在新叢集 apply 會失敗。要排除其他 Secret，改 `backup.yaml` 的 `SKIP`（`namespace/name`，空白分隔）。

## 沒有加密

2026-12-06 決定不加密：加密的話私鑰要另外保管，而這些 side project 的 Secret 外洩的損害有限、換得掉。要知道的是：

- **誰讀得到**：Pi 上的 R2 token（Pi 本身就有這些 Secret，沒有多暴露什麼）、這個 repo Actions secrets 裡的唯讀 R2 token
  （`postgres-backup-check.yaml` 用；fork 的 PR 拿不到）、能登入 Cloudflare 帳號的人。這些人本來就讀得到 PG 的 dump。
- **外洩時最該先換的**：`openlawmaker` 的 `OPENAI_API_KEY`（會被拿去刷 OpenAI 的費用）、`r2-backup`（能寫備份 bucket）、
  `cloudflared/tunnel-token`（能冒充 tunnel）。其他是各 app 的 DB 連線字串、LINE／Google OAuth 憑證、Discord webhook、GHCR pull token。
- 明文在 Pi 上只存在 pod 的記憶體裡（`emptyDir` medium `Memory`），不會落到磁碟。

不用 k3s 內建的 `k3s etcd-snapshot`（可以排程、上傳 S3）：它只支援 embedded etcd，這個叢集是 SQLite。SQLite 官方的備份方式
是停掉 k3s 後複製 `/var/lib/rancher/k3s/server/db/` 和 token 檔，沒有排程，而且 Secret 在裡面一樣是明文（沒開 `secrets-encryption`）。

## 第一次設定

1. 套用 RBAC（ServiceAccount `shared/secrets-backup`，只能 list Secret）。runner 沒有 RBAC 物件的權限，所以要手動：

   ```sh
   ssh <pi> 'sudo k3s kubectl --context default apply -f -' < bootstrap/secrets-backup/rbac.yaml
   ```

2. Cloudflare 後台 → R2 → bucket → Settings → Object lifecycle rules：加一條 prefix `k3s-secrets/`、**7 天後刪除**。
   沒有這條，換掉的舊 Secret 會一直留在 bucket 裡。不需要另外加 bucket lock：Secret 本來就還在叢集裡，被刪掉的損失只是少一份備份。
3. `backup.yaml` 合併到 main 後，`.github/workflows/secrets-backup.yaml` 會 apply CronJob。叢集重建後要重套時跑
   `gh workflow run secrets-backup.yaml`。
4. 手動跑一次確認（export 只印 Secret 的名稱，不印值）：

   ```sh
   kubectl --context default -n shared create job secrets-backup-test --from=cronjob/secrets-backup
   kubectl --context default -n shared logs job/secrets-backup-test -c export
   kubectl --context default -n shared logs job/secrets-backup-test -c upload
   ```

新增或輪替 Secret 之後，下一次排程就會備份到；要馬上備份就照第 4 步手動跑一次。

## 檢查

`.github/workflows/postgres-backup-check.yaml` 每天台北 07:30 也會看 `k3s-secrets/` 最新一份是不是 26 小時內、是不是 0 byte
（`scripts/check-secrets-backup.py`），結果跟 Postgres 的檢查一起發到 Discord。

## 還原

```sh
rclone lsf r2:<bucket>/k3s-secrets/                          # 列出可用的時間戳
rclone copy r2:<bucket>/k3s-secrets/<時間戳>/ ./restore/
jq -r '.items[].metadata.namespace' restore/secrets.json | sort -u \
  | xargs -n1 kubectl --context default create namespace     # 已存在的會報錯，可忽略
kubectl --context default apply -f restore/secrets.json
```

接著照 [actions-runner](../actions-runner/README.md) 重建 `runner-pat`，再照 [postgres-backup](../postgres-backup/README.md) 還原資料庫。
用同一天的兩份備份：`shared/postgres-secrets` 的密碼要跟 `globals.sql` 還原進去的密碼雜湊對得上，不然 postgres-backup 會連不上。
