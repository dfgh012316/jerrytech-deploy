# Secrets backup

把叢集裡手動建立的 Secret 匯出成一個 JSON（`kind: List`），上傳到跟 postgres-backup 同一個 R2 bucket：
`<bucket>/k3s-secrets/<UTC 時間戳>/secrets.json`。重建叢集時（SD 卡壞掉、換新的 Pi、搬到別台機器）一次 `kubectl apply` 回去。

叢集裡其他東西都重建得回來：chart、values、bootstrap manifest 在 git 裡，資料庫有 postgres-backup。只有 `kubectl create secret`
手動建立的 Secret 不在任何地方，這就是它要補的缺口。

**手動跑，不排程**：Secret 很少變，**新增、修改或輪替任何 Secret 之後跑一次**（見下方「備份」）。忘了跑，備份就停在舊的值，
要到還原時才會發現。

## 備份哪些

`kubectl get secrets -A`，排除：

| 排除 | 原因 |
|---|---|
| `kube-system` 整個 namespace | k3s 自己的憑證與節點密碼，重建時 k3s 會重新產生 |
| type `helm.sh/release.v1` | helm 的 release 紀錄。重建後部署流程會 `helm upgrade --install` 重新安裝 |
| type `kubernetes.io/service-account-token` | Kubernetes 自動產生 |
| `actions-runner/runner-pat` | GitHub PAT，權限可能涵蓋這個帳號的所有 repo。重建時照 [actions-runner](../actions-runner/README.md) 到 GitHub 重發一把 |

每個 Secret 只留 `type`、`data`、`immutable`、name、namespace、labels、annotations（拿掉 `last-applied-configuration`）；
`uid`、`resourceVersion` 這類欄位留著的話，在新叢集 apply 會失敗。要排除其他 Secret，改 `job.yaml` 的 `SKIP`（`namespace/name`，空白分隔）。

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

套用 RBAC（ServiceAccount `shared/secrets-backup`，只能 list Secret）。runner 沒有 RBAC 物件的權限，所以要手動：

```sh
ssh <pi> 'sudo k3s kubectl --context default apply -f -' < bootstrap/secrets-backup/rbac.yaml
```

**不要**幫 `k3s-secrets/` 加 R2 的 lifecycle rule：備份是手動跑的，自動過期會把唯一的一份刪掉。也不用加 bucket lock：
Secret 本來就還在叢集裡，被刪掉的損失只是少一份備份。

## 備份

在 repo 裡（manifest 從本機餵過去，Pi 上的 checkout 是舊的）：

```sh
job=$(ssh <pi> 'sudo k3s kubectl --context default create -f - -o name' < bootstrap/secrets-backup/job.yaml)
ssh <pi> "sudo k3s kubectl --context default -n shared wait --for=condition=complete --timeout=10m $job \
  && sudo k3s kubectl --context default -n shared logs $job -c export \
  && sudo k3s kubectl --context default -n shared logs $job -c upload"
```

`export` 的 log 只列出備份了哪些 Secret（名稱，不印值），`upload` 列出 R2 上的檔案。Job 跑完 7 天後自動刪掉。

舊的備份不會自動刪。每份只有幾 KB，留著無妨；輪替時在供應商那邊撤銷了的值，留在舊備份裡也用不了。要清的話用 Cloudflare 後台刪。

## 還原

```sh
rclone lsf r2:<bucket>/k3s-secrets/                          # 列出可用的時間戳
rclone copy r2:<bucket>/k3s-secrets/<時間戳>/ ./restore/
jq -r '.items[].metadata.namespace' restore/secrets.json | sort -u \
  | xargs -n1 kubectl --context default create namespace     # 已存在的會報錯，可忽略
kubectl --context default apply -f restore/secrets.json
```

接著照 [actions-runner](../actions-runner/README.md) 重建 `runner-pat`，再照 [postgres-backup](../postgres-backup/README.md) 還原資料庫。
`shared/postgres-secrets` 的密碼要跟 `globals.sql` 還原進去的密碼雜湊對得上，不然 postgres-backup 會連不上：改過 `postgres` 的密碼，就要重跑一次 Secret 備份。
