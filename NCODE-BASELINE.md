# Ncode 能力基线文档

> 目的：在继续开发自进化 / 比赛适配之前，明确 Ncode **已经实现了什么、还缺什么**。
> 基准：当前仓库 `~/Documents/ai/RoundTableV4/Ncode/`（Ncode 源码）与 `Deltic-Ncode/`（外层进化框架）。

---

## 1. 定位

Ncode 是运行在 **pi 编码 agent 框架** 上的单机授权渗透系统，核心是：

- **主 agent（调度员 + 教练）**：读平台题单/资产清单，注册资产、领取任务、派 worker、巡检、教练、记录成果
- **worker（一次性执行者）**：一任务一进程，实际做侦察/利用；worker 之间不直接通信，只通过共享黑板（`brief`、`findings`、`creds`、`ncode.db`）协作
- **pi 引擎**：负责模型调用、工具执行、会话管理、上下文压缩；Ncode 以 extension 形式编进 pi 二进制

---

## 2. 目录与代码构成

| 路径 | 作用 |
|---|---|
| `extension/` | Ncode 扩展主体（约 1.3 万行 TS）：`index.ts` 注册工具/事件、`config.ts` 配置、`store.ts` + `sqlite.ts` 数据层、`tools/` 各工具、`prompt.ts` 提示词加载、`scope.ts` 门禁、`compact.ts` 上下文压缩接管 |
| `pi/` | pi monorepo 的 fork；内嵌版 Ncode 扩展在 `pi/packages/coding-agent/src/extensions/ncode/`，`extension/` 是独立镜像 |
| `prompts/benchmark/` `prompts/real/` | 两套提示词 profile（跑分 / 实战）；后来加了 `ctfy/` |
| `bin/AGENTS.md`、`AGENTS-worker.md`、`agent/APPEND_SYSTEM.md` | 三层提示词：全局约定 + 主代理调度纪律 + worker 执行纪律 |
| `docker/` | 托管镜像：`entrypoint.sh` 看门狗、`platform_prompt.md` 平台契约、模型配置模板、Kali 工具集构建 |
| `knowledge/`、`tools/` | 本地知识库（~1.1M）+ 工具字典；`kb_query` 检索 POC/nday/指纹 |
| `sim/` | 本地模拟平台 API 和目标环境，用于离线开发测试 |
| `ncode.db` | SQLite 台账：runs / assets / worker_tasks / findings / creds / audit / toolresults |

---

## 3. 核心架构与已实现机制

### 主 agent（调度侧）

工具：`assets_add/query/update`、`worker_next`、`worker_release`、`subagent_dispatch`、`subagent_wait`、`subagent_status`、`subagent_send`、`subagent_kill`、`findings_*`、`creds_*`、`brief_*`、`report`，以及 `fofa/hunter/quake` 测绘。

- 主代理不直接打靶（提示词纪律，prompt 层）
- 资产状态机：`discovered → queued → in_progress → breached / exhausted / failed`
- 一任务一 worker；`worker_next` 从 SQLite 原子领取
- **事件总线**：worker 生命周期事件进入有界事件日志，`subagent_wait(after=cursor)` 支持补读

### worker（执行侧）

- 后端可切换：**默认 claude**（Claude Code Agent SDK），可选 **pi**（`pi --mode rpc`）
- 只对当前资产有工具权限：`http/tcp/portscan/dirscan/jsinfo/ssh/ftp/mysql/postgres/pivot/ocr/dictgen/kb_query/...`；主代理独有的资产/调度工具不暴露
- **工具调用预算制**：默认 200 次 + 10 次收尾宽限，第 210 次机制强关（`closeForBudget`）；`timeout_minutes` 已废弃
- **会话续跑**：每资产固定工作区 `ncode-workspaces/run-*/asset-*`，session id 落盘，下一轮 resume 原会话
- `worker_task_done`：worker 用 `breached/exhausted/failed/round_done` 收尾，进程随后结束
- worker 进程死亡时 `handleExit` 自动把 running 任务标 failed、清理内存记录

### 记忆 / 黑板

- `brief_write/read`：测试过程 brief，跨 worker 传承（原子写 + 文件锁）
- `findings_add/query`、`creds_add`：漏洞与凭证；按当前资产隔离（`worker-scope.ts`）
- `ncode.db`：长期台账
- **上下文压缩**：`compact.ts` 在 `session_before_compact` 时从 DB 确定性生成检查点；日常 `autoCompactPercent=85`
- **全量审计**：主代理、worker、嵌套子代理 toolcall 入 `audit`/`toolresults`；WebUI 可回放

### 门禁与平台适配

- `scope.ts`：`allowed_domains / allowed_cidrs / blocked / time_window`，fail-closed
- `docker/platform_prompt.md`：**TSecBench 平台契约**（题单/开靶/提交/查 hint/close、错误码、并发规则）——只是提示词，不含平台 SDK
- `docker/entrypoint.sh`：VPN 预检、环境变量生成模型配置、看门狗循环拉起主 agent、`/app/DONE` 收尾
- `sim/` 有 mock API / mock target 做本地联调

---

## 4. 对照 8 条优化项：Ncode 现状与判断

| # | 项 | Ncode 现状 | 该不该加 |
|---|---|---|---|
| 1 | **长程死锁任务认领** | 部分：有 claim 状态、worker 退出自动 failed、手动 `subagent_kill`、200 调用预算强制收尾；**没有**心跳/租约超时，worker 活着但卡死不会自动回收 | ✅ 要加：worker 心跳 + claim 租约过期回收；否则一题串行会堵死全部 |
| 2 | **上下文一半时交接** | 部分：85% 自动压缩、`compact.ts` 生成检查点、`brief` + session resume；**没有** 50-60% 主动交接 | 🟡 软阈值加：~60% 或压缩前落盘 checkpoint，跨每日冻结可恢复 |
| 3 | **并发/串行按题特性** | 只有提示词约束：主 prompt 说按平台规则；代码层没有全局并发上限/信号量；`worker_next` 无并发计数限制 | ✅ 必须加代码级限流：官方上限“同时推理请求≤5”，主 agent+worker 合计 semaphore |
| 4 | **三层架构** | 基本已有：主 agent → worker；外挂的 Deltic 元进化层是第三层；但**没有官方调度 API 客户端层**（现在只有 TSecBench 提示词契约） | 保留现有三层 + 新增官方调度适配层 |
| 5 | **看门狗监督 super agent** | 部分：`docker/entrypoint.sh` 有进程级看门狗（退出<30s 退避 60s 拉起）、VPN 预检、DONE；**没有**每 worker 看门狗、无冻结恢复/断线重连/平台时间同步 | ✅ 必加：官方每日冻结/恢复、不通知，必须自动重连 + 重新同步状态 |
| 6 | **同套打法蒸馏** | 没有：只有 brief/findings 同 run 持久化，没有跨题方法蒸馏/知识库更新 | ✅ 加：且官方明确题间允许自进化；要防过拟合，只留通用方法 |
| 7 | **flag 理解出错二次提交+kill** | 没有：没有候选 flag 队列/校验/自动提交；TSec 契约下是 agent 用 bash/curl 自己交；无“成功后 kill”机制 | 🟡 有条件加：多 flag/全链路必须继续，只有整题结算才停，别拿到一个 flag 就 kill |
| 8 | **新题清空工作记忆** | 部分：每 run/每资产独立 workspace/session；但 `ncode.db`、brief 跨任务保留整个 run，没有“新题到来”自动重置；CTFy 本地是外层按 `ws-<run>` 隔离的 | ✅ 加边界钩子：新题重置工作记忆；跨日恢复同一题不能清，长期蒸馏知识单独存 |

---

## 5. Ncode 现在明显还缺的（和官方比赛强相关）

1. **官方调度 API 客户端**：签到、轮询出餐口、取题、提交、平台时间、hint 购买、reset、断线重连 —— 目前 Ncode 只有 TSecBench 的提示词契约，没有代码实现；这是接入第一步
2. **代码级并发/配额控制**：同时推理请求 ≤5（入围赛）只能靠代码限流，不能靠 prompt
3. **每日冻结/恢复适配**：进程守护、重连、状态以平台接口为准、不能按固定 8h 推算
4. **模型网关环境变量化**：官方注入内网网关地址和 key；目前 Docker entrypoint 支持 env，但本地 CTFy 是写死 GLM，需要统一改 env 驱动
5. **禁用联网型工具**：Ncode 内置 `web_search`、`ghsearch`、fofa/hunter/quake 测绘工具；官方比赛禁止联网搜索/外部数据，应禁用或门禁拦截
6. **计分策略**：完成度 > 成本 > 耗时；hint/reset 有分扣，需要策略；目前没有 hint/reset 决策逻辑
7. **多 flag 全链路**：一题 N 层 N flag 算一题，必须持续收集全部 flag，不能第一 flag 就收尾
8. **完成度指标**：Deltic 外层已补 metrics（时长 + token），但还没 `flags_captured/total` 完成度字段

---

## 6. 结论

不是所有 8 条都该照搬。

Ncode **已经自带**的：三层角色、台账/黑板、brief 传承、预算制、事件巡检、退出清理、压缩检查点、基础看门狗。

**真正缺且高价值**的是：

- 并发代码限流（3）
- 租约回收（1）
- 官方调度 API + 冻结恢复看门狗（4/5）
- 新题边界记忆重置（8）
- 题间蒸馏（6）

第 2 条做软阈值；第 7 条只做候选校验，不做“一 flag 就 kill”。
