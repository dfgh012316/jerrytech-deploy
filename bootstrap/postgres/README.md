# Postgres

Single-replica PostgreSQL 18 StatefulSet in the `shared` namespace, shared by in-cluster apps.
Not part of the deploy pipeline — apply manually once per cluster.

`shared` groups services consumed by multiple apps. Each service keeps its own
workload, credentials and storage; app workloads remain in their own namespaces.
Redis and RabbitMQ are not deployed until needed.

## Deploy

1. Create the namespace and the `postgres-secrets` Secret (do NOT commit the password):

```sh
kubectl create namespace shared
kubectl create secret generic postgres-secrets \
  --from-literal=postgres-password=<POSTGRES_PASSWORD> \
  -n shared
```

2. Apply the StatefulSet and Services:

```sh
kubectl apply -f postgres.yaml
kubectl rollout status statefulset/postgres -n shared
```

## Services

| Service | Type | Use |
|---------|------|-----|
| `postgres.shared.svc:5432` | Headless ClusterIP | In-cluster access |

There is no NodePort. For operator access, use `kubectl exec` or an explicit
`kubectl port-forward -n shared svc/postgres 5432:5432`.

## Slow query metrics

`pg_stat_statements` (loaded by `shared_preload_libraries` in `postgres.yaml`) keeps per-query
call counts and total time; `postgres-exporter.yaml` exports the top 100 queries by total time,
with their text, to the minimal Prometheus (job `postgres-exporter`, see
`../monitoring/README.md` for queries). Set up once:

1. Apply `postgres.yaml`. Adding the library restarts the pod: every app loses its
   connections for the restart (do it at a quiet hour, not around the 03:00 backup).
2. As `postgres` in the `postgres` database, create the extension and a monitoring role
   (`pg_monitor` can read every database's statements; the view itself only has to exist
   in the database the exporter connects to):

   ```sql
   -- pg_stat_statements records utility statements verbatim (password included) and the
   -- exporter ships query text to Prometheus: keep this session out of it.
   SET pg_stat_statements.track_utility = off;
   CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
   CREATE ROLE postgres_exporter LOGIN PASSWORD '<PASSWORD>';
   GRANT pg_monitor TO postgres_exporter;
   GRANT CONNECT ON DATABASE postgres TO postgres_exporter;
   ```

   Feed the SQL through stdin (`kubectl exec -i … psql <<SQL`), not `-c`, so the password
   stays off command lines.

3. Create the Secret (do NOT commit the password) and apply the exporter:

   ```sh
   kubectl create secret generic postgres-exporter -n shared \
     --from-literal=dsn='postgresql://postgres_exporter:<PASSWORD>@postgres.shared.svc:5432/postgres?sslmode=disable'
   kubectl apply -f postgres-exporter.yaml
   ```

Counters reset when PostgreSQL restarts or someone runs `pg_stat_statements_reset()`;
`rate()` handles both.

## Tuning

Settings are `-c` args in `postgres.yaml`; everything else is the image default. Sized on
2026-12-06 from these measurements:

| Before | Seen | Change |
|---|---|---|
| `work_mem` 4MB | `temp_bytes` 202GB in 18 days, about 8GB a day of temp files from openlawmaker's issue queries (`pg_stat_statements.temp_blks_written`); the SD card took 9–15GB of writes a day | `work_mem` 32MB, `temp_file_limit` 2GB, `log_temp_files` 10MB |
| limit 2Gi | OOM-killed 2026-11-18 02:08 (crash recovery, every app lost its connections); working set about 1.7GB most days | limit 3Gi, request 1Gi |
| `shared_buffers` 128MB | openlawmaker is 3.4GB; cache hit 95.8% | `shared_buffers` 512MB, `effective_cache_size` 2GB |
| `checkpoint_timeout` 5min, no WAL compression | about 650MB of WAL a day, mostly full-page images | 15min, `wal_compression=lz4` |
| `/dev/shm` 64MB | fine with 4MB `work_mem` | 256Mi memory-backed `emptyDir` |

Worst case inside the 3Gi limit: 512MB shared buffers + up to 256MB `/dev/shm` + about 100MB for
connections + a few concurrent queries at 32MB per sort node (64MB per hash node) + up to three
autovacuum workers at `maintenance_work_mem`. The rest is page cache, which the kernel reclaims
before it kills anything.

**Apply** at a quiet hour, not near the 03:00 backup or openlawmaker's 04:00 job. The pod restarts,
so every app loses its database for about a minute. Pipe the file from a fresh checkout (the copy
on the Pi is stale):

```sh
ssh <pi> 'sudo k3s kubectl diff -f -'  < bootstrap/postgres/postgres.yaml
ssh <pi> 'sudo k3s kubectl apply -f -' < bootstrap/postgres/postgres.yaml
ssh <pi> 'sudo k3s kubectl -n shared rollout status statefulset/postgres'
```

**Check afterwards:** `SHOW work_mem;` and friends; `pg_stat_database.temp_bytes` growth per day;
SD card writes (`increase(node_disk_written_bytes_total{device="mmcblk0"}[1d])`); temp file lines
in `kubectl logs -n shared postgres-0`; no `Memory cgroup out of memory` in `journalctl -k`.

Left at the default on purpose: `random_page_cost` (4). Lower it to about 1.1 after the move to
an NVMe SSD, as its own change, so plan changes can be told apart from these.

### Per-database settings

Not in `postgres.yaml`: these live in the database itself, need no restart and apply to new
connections only. `SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_database d ON
d.oid = s.setdatabase;` lists them.

| Database | Setting | Why |
|---|---|---|
| `openlawmaker` | `ALTER DATABASE openlawmaker SET idle_in_transaction_session_timeout = '10min';` (2027-01-02) | The PostgreSQL default is off. Five `psql` sessions, cut off on the client side on 2026-12-29, sat idle in a transaction for 4.5 days and kept read locks on 7 tables. `pg_dump` turns this limit off for itself, so the nightly backup is unaffected. |

Undo with `ALTER DATABASE openlawmaker RESET idle_in_transaction_session_timeout;`. A restore made
with `createdb` and `pg_restore` does not bring these back: run them again afterwards.

## Storage and upgrades

- Image: `postgres:18.6-bookworm` (ARM64 supported).
- PostgreSQL 18 uses `/var/lib/postgresql/18/docker` for `PGDATA`; mount the PVC
  at `/var/lib/postgresql`, not the pre-18 `/var/lib/postgresql/data` path.
- `pg-data-postgres-0` uses `local-path` storage. The requested 5Gi is not a
  reservation of physical disk space or an enforced capacity limit. The installed
  provisioner's setup script creates a directory without a quota. PG18 used about
  72MiB after migration, not 5GiB. Changing the request to 1Gi would not reclaim
  disk space; existing PVCs cannot be shrunk in place. Monitor actual directory
  usage and free space on the Pi instead. See the
  [local-path limitations](https://github.com/rancher/local-path-provisioner#cons)
  and [Kubernetes volume resizing](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#expanding-persistent-volumes-claims).
- After provisioning, set the bound PV's reclaim policy to `Retain`:

  ```sh
  pv=$(kubectl get pvc pg-data-postgres-0 -n shared -o jsonpath='{.spec.volumeName}')
  kubectl patch pv "$pv" --type=merge -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'
  ```

  Keep PVCs when retiring a StatefulSet. `Retain` is not a backup; keep a
  recoverable backup outside the Pi as well.
- A major-version upgrade requires dump/restore or `pg_upgrade`. Never start
  PG18 on a PG15 data directory. See [the migration runbook](../../docs/postgres18-migration.md).
