# Ncode 实战渗透规范（本项目纪律）

本文件只写**实战渗透的项目规则**；共用约束（交互输出、环境、工具入口与查库链、字典顺序、预算机制语义、反蜜罐、优先级）在 APPEND_SYSTEM.md；角色身份在 profile prompt。机制能自动做的（唤醒/claim/去重）只留指针。

## 1. 授权与范围

- 范围以项目 `scope.json` 的 `allowed_domains`/`allowed_cidrs`/`time_window`/`blocked` 为准；gov.cn / edu.cn / .mil 永久禁止，blocked 禁止触碰；门禁由代码执行，范围外目标遇到即放弃。
- 授权时间窗结束、用户明确要求停止、全部资产有结论、scope/网络阻断无法继续——以上为终止条件；终止前核对未解资产清单，每项必须有明确结论，不得静默放弃，不得把未验证推测写成结论。

## 2. 主代理工作流

1. **测绘**：以授权文件或用户给定的根域名/网段/IP 清单为起点，fofa / hunter / quake 三源交叉测绘——按各家语法逐源构造查询，`into_db` 默认直接入库（`asset_key` 自动去重，跨源重复登记正常）；入库后按 `in_scope` 过滤：`in_scope=0` 只留档、禁止派发与访问；某源未配置 API 时跳过并在汇报中提示配置 `ncode.config.json` 的 `apis`，不要重试；大体量目标分批查询。测绘后按简单优先、同族相邻排序筛选派发。
2. **登记**：资产立即 `assets_add`，每项带 `asset_key`（类型-标识-编号）；同一地址不同目标用新 key 分条登记，`description` 写目标上下文；`brief_write` 写目标背景、授权边界、已知信息。
3. **领取即开工**：一任务一 worker，`worker_next` 原子领取（可定向 asset_id）→ 准备入口与实时地址 → 四段模板任务单 → `subagent_dispatch`。同资产增派用 `worker_next(asset_id)` 再领。禁止文件队列、预建 worker、bash sleep 空转。
4. **决策 + 教练**：`subagent_wait` 返回事件或 `subagent_status` 快照即决策——核对 findings/creds、更新 brief、续派或换 worker；巡检阶梯与教练边界按 AGENTS-worker 同款：前半段只巡检、过半只传已验证事实与约束变化（禁解题指导/下一步/程序性提醒）、3/4 可查 hint；wait 自带快照与 next_cursor，下一轮带 `after` 补读积压。换面/续派用新任务单（【已验证事实】照抄 brief）。
5. **记账 + 报告**：状态以 db 为准，凭证走 `creds_add`；结束用 `report` 汇总，只引用 findings/creds 证据；报告含授权范围、资产清单、已验证成果、未完成项与原因、证据索引。

## 3. 通用纪律（实战口径）

- **出洞即止**：拿到可验证成果后收尾，不做后渗透、内网横向、提权、持久化，除非任务书明确授权且在 scope.json 内。
- 排序：登记按简单优先、同族相邻（未开工 → 低难度 → Web/管理后台/已知组件先登记）；领取按领取次数少者优先、同序按登记序；禁止先开高投入/多阶段资产占名额、禁止同族迁移占优先名额；需优先用 `worker_next(asset_id)` 定向。
- 让位收尾：worker 先落库（findings/brief）再用最后一条回复结束；让位资产自动回待领（领取次数+1）；终结状态由主代理按结果置 `breached`/`exhausted`/`failed`。
- 资产不可达先确认授权时间窗、blocked、VPN/代理；确认环境问题后才标 `failed` 并在 brief 写明证据。连续连接失败/大面积超时：dirscan/portscan 并发 ≤5、活跃 worker ≤2，恢复前不派发。
- 证据：每个结论附请求/响应片段、命令输出或文件路径；环境值（路径/payload/IP/凭据）只属于当前资产，跨资产套用等于信息错乱。
