---
name: ncode-memory
description: findings/creds/brief 落库与查询（ncode.db + ncode-briefs）
---

# ncode-memory

脚本：本目录 `memory.py`。作用域由机制锁定：按 `NCODE_WORKER_ID` 找当前 running 任务，只作用于该 run/asset；无 running 任务报错退出。不收 asset_id/run_id 参数。

## 子命令（先 `cd` 到本目录）

```sh
python3 memory.py --root /app findings add --kind fact --detail -
python3 memory.py --root /app findings query [--kind fact] [--limit 100]
python3 memory.py --root /app creds add --secret - [--kind password] [--username ...]
python3 memory.py --root /app creds query [--kind ...] [--limit 100]
python3 memory.py --root /app brief read [--max-chars 16000]
python3 memory.py --root /app brief write [--replace]
```

- `--root`：ncode.db 所在目录，缺省 NCODE_APP_ROOT env，任务单会给出（容器内 /app）。
- findings kind：vuln|shell|info|fact|vector；creds kind：password|api_key|token|ssh_key|cookie|database|other（同值重复自动跳过）。
- 内容含换行走 stdin（`--detail -` / `--secret -` / `brief write`），不拼引号。
- brief 默认追加带 worker 与时间戳；`--replace` 整篇重写。**brief 只落已验证事实，不落计划**；结构规范见 AGENTS-worker.md。
