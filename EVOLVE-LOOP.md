# Deltic-Ncode 自进化循环（EVOLVE-LOOP）

这套框架把 Ncode 变成**无人值守的自主解题/进化循环**：自动从 CTFy 目录选题 → 申请 debug 环境 → 切 WireGuard → 跑 Ncode(pi worker) → 自动交卷判分 → 回收指标 → 蒸馏/复检 → 再选题，由看门狗兜底。

## 文件

| 文件 | 作用 |
|---|---|
| `auto_evolve.py` | 主循环：目录同步、任务租约、并发调度、解题执行、判分、蒸馏、flag 复检、记忆清理 |
| `evolve_watchdog.py` | 看门狗：heartbeat 监控、重启主循环、回收僵死租约、行为异常审计（重复工具调用/停滞/token 无增长）、平台健康探针 |
| `evolve_loop` DB | `run-local/evolve-loop.db`（SQLite WAL：challenges/leases/runs/candidates/playbook/events） |
| 日志 | `run-local/evolve-loop.log`、`run-local/evolve-watchdog.log` |
| 运行数据 | `run-local/evolve-catalog.json`、`run-local/playbook.jsonl`、`run-local/evolve-archive/` |

## 8 条设计落地映射

| # | 设计 | 实现位置 |
|---|---|---|
| 1 | 长程死锁任务认领 | `leases` 表 + `claim_lease`/`update_lease`/`reap_leases`；心跳每 30s，租约超 `EVOLVE_LEASE_TTL`（默认 300s）自动回收重派 |
| 2 | 上下文一半提交交接 | `latest_context_tokens()` 监控 session usage；达到 `EVOLVE_HANDOFF_FRAC`(默认 0.5 × 1M) 写 `HANDOFF.md`，kill 旧会话并以同 workspace/同 ncode.db 新起 session 续跑（`EVOLVE_HANDOFF_RESTART=1`） |
| 3 | 并发/串行按题特性 | `CONCURRENCY` 并发槽 + `HEAVY_CONCURRENCY`(默认1) 重题（pwn/kernel/reverse/crypto/quickjs/rust）串行 + `SUBNET_LOCK` 同子网去重（`create_ready_env` 冲突自动重建） |
| 4 | 三层架构 | Meta 层(`auto_evolve`/`evolve_watchdog`) → Ncode 主 Agent → Ncode workers；黑板上报 `ncode.db`/briefs |
| 5 | 看门狗监督 super agent | `evolve_watchdog.py`：heartbeat 过期重启主循环、僵死 lease 清 PID 组、重复工具调用/停滞/token 不涨审计、平台 API 探活 |
| 6 | 同套打法蒸馏（防过拟合） | `distill_challenge()`：只记录**通用技术标签**（TECH_CATALOG 词表），且必须出现在 **≥2 个不同 challenge** 才写入 `playbook`；下次运行以“通用打法参考”注入 prompt |
| 7 | flag 理解错误二次审计 | 错判候选存 `candidates` 表；`recheck_candidates()` 生成规范化变体（FLAG/flag 包装等），用新 debug env 重新提交；若判对 → 标记 solved 并 `kill_agents_for_challenge()` 安全杀掉该题仍在跑的 Agent |
| 8 | 新题/老题关闭 → 记忆清空 | `refresh_catalog()` 检测消失的题目 → `status=closed` → `clear_memory_for_challenge()` 归档摘要并清空 workspace/sessions 工作记忆 |

## 运行控制

```bash
cd Deltic-Ncode

# 一键：目录刷新（干跑）
python3 auto_evolve.py --refresh-only
python3 auto_evolve.py --dry-run

# 状态
python3 auto_evolve.py --status

# 手动运行主循环（前台 / nohup）
python3 auto_evolve.py

# 看门狗（自动拉起/守护主循环）
python3 evolve_watchdog.py
```

环境下变量（全部可选）：
```
EVOLVE_BENCHMARKS      逗号分隔 benchmark id/名字（默认 tpctf-2026 + CTF-Arena-v2）
EVOLVE_CONCURRENCY     总并发（默认 4）
EVOLVE_HEAVY_CONCURRENCY 重题并发（默认 1）
EVOLVE_BUDGET_EASY/MEDIUM/HARD 分钟（默认 20/35/60）
EVOLVE_MAX_ATTEMPTS    单题最多尝试次数（默认 4）
EVOLVE_HANDOFF_FRAC    交接阈值（默认 0.5）
EVOLVE_HANDOFF_RESTART 1/0 交接后是否重启新 session（默认 1）
EVOLVE_LEASE_TTL       租约超时秒（默认 300）
```

## launchd 常驻（无人值守）

见 `install_evolve_launchd.sh`（会安装 `com.deltic.evolve` 主循环 + `com.deltic.evolve-watchdog` 看门狗；关会话也继续跑）。

## 从规划文档借鉴的额外工程点（已做 / 待做）

已并入：
- 分层看门狗：小看门狗（平台 API 探活）/ 大看门狗（每 20 分钟深度审计）+ 事件触发审计（重复工具调用、长期无产出、token 不增长）
- flag 错判二次审计（candidates + 变体重提交 + 正确后安全 kill）
- 记忆清理（题目关闭触发归档+清空）
- 蒸馏门禁（跨题≥2 才入库）

下一步适配（与比赛/RSI-A 相关，但不在本 loop 内核里混写）：
- 比赛适配守护：轮询放题、宝箱监控、attachments/env_state 注入、平台时间同步、冻结恢复、reset API 决策
- RSI-A 遗传图谱层：节点（种子/普通/分支）+ git worktree + 复盘/经验/指导记忆 + 回归器/minibatch/评测器/进化器 Agent 门禁
