# 自进化适配手册（adapter_hand_off）

本仓库有两层自进化，适配时**先分清目标**：

1. **解题循环层**（`auto_evolve.py` / `evolve_watchdog.py`）：让 Ncode 无人值守刷 CTFy 题，已有 8 条机制（租约/交接/并发/看门狗/蒸馏/flag 复检/记忆清空），**不需要改**即可跑（已 launchd 常驻）。
2. **代码自进化层**（`evolution_graph.py` / `evolution_adapter.py` / `evolution_loop.py` / `eval_ncode_node.py`）：RSI-A 遗传图谱 + 适配层。**适配新场景主要改这一层**。

## 核心不可动的东西

- `evolution_graph.py` 的节点数据结构/图谱语义（`seed`/`normal`/`branch`、parent、score、retrospective、node_reads 门禁、节点归档 `run-local/node-archive/`）。可加字段，不改语义。
- `evolution_loop.py` 的流程：init seed → 读门禁（≥10 节点/≥5 top20）→ `new`（git worktree + prompt）→ 回归 → minibatch → 评测 → 复盘 → `archive_node`。
- 节点完整源码只存在 git 分支/commit（`evo/<label>`），节点目录只存 `meta.json / eval.json / retrospective.md / diff.patch / manifest.json`，避免整树复制。

## 需要适配的钩子（只改 `evolution_adapter.py` 或新增 Adapter 子类）

1. **regress(node_dir)**：基础功能回归；失败返回 `(False, feedback)`，反馈给进化器 Agent 修到过。
   - 现有 `NcodeCtfAdapter.regress`：必需文件存在 + `py_compile` 关键脚本；可按需加单测/冒烟。
2. **select_minibatch(limit)**：从评测集选小批任务（快速判断候选是否进化）。
   - 现有：从 `run-local/evolve-loop.db` 取未解 easy/medium 题；可换成固定 minibatch 或按分布抽样。
3. **evaluate(node_dir, tasks, full)**：对节点 worktree 在 tasks 上评测，返回
   `{score, solved, total, tokens, duration_s, trace, details}`。
   - 现有默认实现：`eval_ncode_node.py`（用该节点 worktree 里的 `agent/pi`、prompt、submit_result 走同一 CTFy debug 环境管道）；也可通过 `EVOLUTION_EVAL_CMD` 接外部评测器。
   - 全量评测建议在 `full=True` 时接全 benchmark 并计算 p80（达到最终 80% 得分的时间/token）。
4. **evolver_prompt(memory, parent, node_dir)**：进化器 Agent 的输入模板；`memory` 已含 top-k 节点摘要 + 经验记忆 + 指导记忆（`evolution_graph.resident_memory()`）。可追加任务 spec、门禁要求。
5. **audit_memory(experience, guidance)**：独立干净记忆的审计 Agent 钩子（增量维护、去重、冲突、30k 上限）；默认为 no-op。

## 推荐接入步骤

```bash
# 1. 看图谱/初始化 seed
python3 evolution_loop.py init
python3 evolution_graph.py list

# 2. 准备一棵候选树（创建 git worktree + 生成 prompt）
python3 evolution_loop.py new --parent 1 --kind normal --summary "改进方向"

# 3. 让进化器 Agent 改 worktree（也可用 auto 一键）
EVOLUTION_AGENT_CMD='claude -p' python3 evolution_loop.py auto --parent 1 --summary "改进方向"

# 4. 回归 + minibatch 评测 + 复盘 + 归档
python3 evolution_loop.py evaluate <node_id>
python3 evolution_graph.py archive
```

环境变量：`EVOLUTION_ADAPTER`（默认 `ncode-ctfy`）、`EVOLUTION_MINIBATCH`(默认 4)、`EVOLUTION_TASK_BUDGET_MIN`(20)、`EVOLUTION_EVAL_CMD`、`EVOLUTION_AGENT_CMD`、`EVOLUTION_AGENT_TIMEOUT`。

## 稳定性提示（需人工多检查）

- 候选节点评测会开真实 debug env，注意每日配额（已调 `eval.debug.max_per_day=500`）与并发（建议评测串行，避免和 `auto_evolve` 抢子网/配额）。
- 节点归档后 worktree 可按需 `git worktree remove` 清理；git 分支/commit 必须保留（节点代码来源）。
- 失败/超时：`eval_ncode_node.py` 有 budget 强杀与状态回收；`evolve_watchdog.py` 会回收僵死租约。
- 记忆增长：`evolution-experience.md` 超 30k 会截断保留头部+新尾部；定期跑记忆审计 Agent 做真正增量维护。
