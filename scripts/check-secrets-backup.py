#!/usr/bin/env python3
"""檢查 R2 上最新一份 k3s Secret 備份：多久前、檔案是不是空的。

stdin 讀 `aws s3api list-objects-v2 --prefix k3s-secrets/ --output json` 的輸出，把報告印到 stdout；
有問題就 exit 1。由 .github/workflows/postgres-backup-check.yaml 呼叫，也可以在本機餵假資料測。

環境變數：
  MAX_AGE_HOURS   最新一份備份最多可以是幾小時前（預設 26）
"""
import datetime as dt
import json
import os
import sys

MAX_AGE_H = float(os.environ.get("MAX_AGE_HOURS", "26"))


def main():
    raw = sys.stdin.read().strip()
    objects = json.loads(raw).get("Contents", []) if raw else []
    # k3s-secrets/<時間戳>/secrets.json
    backups = [o for o in objects if o["Key"].count("/") == 2 and o["Key"].endswith("/secrets.json")]
    if not backups:
        print("問題：R2 的 k3s-secrets/ 底下沒有任何 Secret 備份")
        return 1

    def modified(o):
        return dt.datetime.fromisoformat(o["LastModified"].replace("Z", "+00:00"))

    latest = max(backups, key=modified)
    age_h = (dt.datetime.now(dt.timezone.utc) - modified(latest)).total_seconds() / 3600
    print(f"最新 Secret 備份：{latest['Key']}（{age_h:.1f} 小時前，{latest['Size']} B，共 {len(backups)} 份）")

    problems = []
    if age_h > MAX_AGE_H:
        problems.append(f"最新一份是 {age_h:.1f} 小時前，超過 {MAX_AGE_H:g} 小時：Secret 備份可能停了")
    if latest["Size"] == 0:
        problems.append("最新一份是 0 byte")
    for p in problems:
        print(f"問題：{p}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
