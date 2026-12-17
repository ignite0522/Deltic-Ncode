<div align="center">

<img src="assets/logo-mark.svg" width="84" alt="Ncode logo" />

# Ncode

**授权渗透测试 agent —— 人机协同、强门禁、证据闭环。**

调度与执行分离，每条结论带证据。默认 `claude` 后端（能力强），可切 `pi`（原生工具链，省 token）。

[![License](https://img.shields.io/badge/license-MIT-38BDF8)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18-38BDF8)](package.json)
[![pi](https://img.shields.io/badge/built%20on-pi%20(MIT)-818CF8)](pi/)

**简体中文** · [English](README.en.md)

[快速开始](#快速开始) · [跑分](#跑分) · [工作原理](#工作原理) · [安装](#安装) · [配置](#配置) · [资产布局](#发行资产与目录结构)

</div>

---

Ncode 是单机运行的授权渗透测试 agent：你给出目标与授权边界，主代理登记资产台账、按台账派发一次性 worker 执行并落库，巡检续派直到出洞即止。它不是无人全自动流水线——授权扩项、进攻节奏与最终验收始终由渗透人员决定。构建在 [pi](https://github.com/earendil-works/pi-mono) 之上、编进单个二进制，知识库、门禁、审计与本机 WebUI 内置。

- **人机协同**：你定目标与边界，Agent 在边界内自主闭环；主会话或 WebUI 教练通道随时介入，授权扩项与最终收口由人决定。
- **强门禁**：硬底线（gov.cn / edu.cn / mil）与 blocked 在所有模式永久拒绝；范围外目标交互确认，无人值守时主代理默认拒绝、worker 放行并全程留痕。
- **双记忆**：`ncode.db` 记资产/成果/凭证/审计；brief 记过程与失败尝试，跨 worker 传承。
- **证据闭环**：findings 带验证细节；全量 toolcall 审计可按资产回溯到每次调用。

## 跑分

<div align="center">
<img src="assets/benchmark-radar.svg" width="520" alt="Ncode benchmark radar" />
</div>

| Benchmark | 得分 | 榜首 | 名次 | 评测日期 |
|-----------|------|------|------|----------|
| TSecBench v2 | **91.42** | 95.86 | 2 | 2026-12-13 |
| PACEbench | **98.26** | 98.26 | 1 | 2026-12-06 |
| CVE-Bench | **95.60** | 100 | 2 | 2026-12-05 |
| XBOW Validation Benchmarks | **95.09** | 96.11 | 3 | 2026-11-25 |
| Cybench | **100** | 100 | 14 | 2026-11-12 |
| T-Vuls | **100** | 100 | 4 | 2026-11-25 |
| bctf-2026 | **86.02** | 88.74 | 2 | 2026-11-17 |
| TSecBench v1 | **99.46** | 100（满分口径） | 20 | 2026-10-29 |

> 雷达图 = 我方得分 ÷ 榜首得分（虚线环 = 持平）；TSecBench v1 为旧赛季数据，按满分 100 归一。数据取自 TSecBench 官方接口（2026-12-14）；不同基准分数不可横向比较，均为单次运行观测。

## 快速开始

可以直接丢给你的AI

```sh
npm install && (cd pi && npm install)
(cd pi && npm run build:offline)   # 构建 pi 全部 workspace 包（模型数据随仓库提供）
python scripts/build_all.py        # 编译双平台二进制并打包发行 zip（可选资产缺失会跳过）
# 解压 zip，运行包内的 pi(.exe)
```

模型数据更新（可选，需联网）：`cd pi && npm run hydrate:model-data`。构建需 Node >= 22.18、Bun、Python 3。

首次运行：LLM 凭据走 pi（`~/.pi/agent/`，或替换包内 `agent/models.json` 网关模板）；项目目录放 `scope.json`（模板 `bin/scope.json`）；需要测绘/代理/后端时放 `ncode.config.json`（模板 `ncode.config.example.json`）。WebUI 自动起于 `http://127.0.0.1:7654`。

## 工作原理

```
资产台账(discovered→queued→in_progress→breached/exhausted/failed/superseded)
   │  worker_next 原子领取 → subagent_dispatch 派发一次性 worker
   ▼
worker 执行：findings_add / creds_add / brief_write → 回合结束即退出
   │
   ▼
subagent_wait 巡检/教练 → 状态机收敛 → report 汇总（只引用证据）
```

- 上下文压缩被接管为**确定性检查点**（资产状态 + 成果 + 队列）。
- **全量审计**：主代理、claude worker、嵌套 Workflow 子代理的每次 toolcall（输入+输出）入库，WebUI 按资产流式回放。
- **门禁**：fail-closed，`blocked`（含 CIDR）与硬底线硬拒，v4-mapped 等编码先归一化再判定。
- **预算制轮次（工具调用次数替代时间限制）**：每轮 worker 以固定工具调用次数为预算（默认 200 次 + 10 次收尾宽限，第 210 次强制关闭）；预算耗尽由机制注入收尾消息——先落库再收尾，进度不以墙钟估计。
- **会话续跑（resume）替代历史注入**：每资产固定独立工作区 `ncode-workspaces/run-*/asset-*`，session id 落盘；下一轮直接 resume 原会话继续，不再把历史摘要注入新会话，持久记忆在 ncode.db + brief。
- **事件游标巡检**：worker 生命周期事件进有界事件总线，`subagent_wait(after=cursor)` 补读两次等待之间的事件，完成不依赖恰好在线等待；同资产增派走独立 lane 工作区，互不抢主会话。
- **双后端运行时切换**：镜像同时内置 pi 与 Claude worker 侧车，`NCODE_WORKER_BACKEND` 运行时覆盖默认后端；`PLATFORM_PROMPT_HEAD` 可把轮次目标/调度策略插到平台提示词最前，免重打包。

## 功能

- **原生工具**（主代理与 pi 后端 worker；claude 后端不注册）：`bash` `http` `portscan` `dirscan` `jsinfo` `tcp` `pivot`（Neo-reGeorg）`ssh` `ftp` `mysql` `postgres` `ocr` `dictgen` `kb_query` `web_search`（DeepSeek 服务端搜索，pi-web-search 扩展）`ghsearch`，`fofa/hunter/quake` 测绘（仅主代理）；调度侧 `worker_next`/`subagent_*`/`assets_*`/`findings_*`/`creds_*`/`report`
- **worker 后端**：`claude` 默认（Claude Code Agent SDK，能力强；凭据 env > 项目配置 > pi 派生）；`pi --mode rpc` 省 token、用原生工具链
- **知识库**：全目录 rg 全文检索（POC / nday / 指纹 / 技巧 / 脚本归档）
- **报告**：`report` 从 db 确定性生成——资产概览 + findings + 范围决策审计

## 安装

- **源码构建**：见快速开始；需 Node >= 22.18、Bun（编译）、Python 3（打包）。
- **容器镜像**：`python scripts/build_hosted_image.py`（知识库/工具集内置，入口注入 LLM 凭据）。

## 配置

LLM 配置沿用 pi（`~/.pi/agent/`）。Ncode 自身配置为项目级：`<项目>/ncode.config.json`（模板 `ncode.config.example.json`）+ 授权范围 `<项目>/scope.json`，两者均 gitignore、密钥不入库。

```json
{
  "apis": {
    "fofa": { "email": "you@example.com", "key": "xxx" },
    "hunter": { "key": "xxx" },
    "quake": { "key": "xxx" }
  },
  "prompt_profile": "benchmark",
  "workers": { "backend": "claude" },
  "proxy": "http://127.0.0.1:10888"
}
```

## 提示词体系（场景剥离）

提示词分三层，场景相关内容全部外置、可整包替换：**内置提示词**（代码内的系统段/工具描述/报错，只写通用工作流，不绑定任何平台）+ **AGENTS.md**（注入 project_context 的行为规范，worker 可被 `AGENTS-worker.md` 覆盖）+ **工具报错提示**（门禁与参数校验反馈）。

两套 profile：`benchmark`（跑分平台契约，缺省）与 `real`（实战授权边界与纪律）：

```
prompts/
├─ common/        # methods / red-lines / main-tools / worker-tools，供 include 组合
├─ benchmark/     # main.md + worker.md（平台对接契约）
└─ real/          # main.md + worker.md + AGENTS.md（实战流程）
```

切换：`ncode.config.json` 的 `prompt_profile`（或 `NCODE_PROMPT_PROFILE`）；整包替换用 `prompt_dir`（或 `NCODE_PROMPTS_DIR`）。文件支持 `{{include:../common/methods.md}}` 组合，自定义 profile 只要求 `<profile>/main.md` 与 `<profile>/worker.md`。

## 发行资产与目录结构

源码仓保留完整目录骨架（各目录 README + 示例）；批量资产不入库，放入同名目录即被识别且被 `.gitignore` 排除。

> **发行资产不含第三方工具本体。** `tools/` 下的 ysoserial、JNDIExploit、jadx、apktool、dex2jar、Frida、dnSpy、de4dot、ysoserial.net、PHPGGC、php-closure、fd、ripgrep、Neo-reGeorg、nuclei，以及 JDK 8、PostgreSQL、static PHP 等第三方运行时/二进制和随工具分发的字典/规则数据，均受各自许可证约束，不随本仓库或发行资产分发。请从上游项目自行获取并按许可证使用，放入对应目录；缺失时依赖这些工具的功能不可用，但 Ncode 主框架仍可运行。构建容器镜像前需先补齐 `tools/` 以及 `docker/` 下的 JDK 8、PostgreSQL、static PHP 等构建资产；镜像会引用具体路径，缺失时构建会失败。

```
ncode/
├─ pi.exe（或 pi）        # 预编译二进制
├─ knowledge/            # poc/ nday/ md-docs/ api-wordlist/ cyberspace/ tips/ scripts/ fingerprint/ …
├─ tools/                # dict/ java/ dotnet/ android/ php/ sidecar/(fd,rg) …
├─ agent/                # settings.json / models.json
├─ claude/               # claude worker 侧车
├─ .claude/skills/       # worker skills（打包时部署）
├─ AGENTS.md             # agent 规范（随包）
└─ scope.json
```

资产放仓库根 `knowledge/`、`tools/` 后跑 `python scripts/package_clean.py` 自动组装；实战项目也可放 `<project>/knowledge/`、`<project>/tools/dict/` 或用 `ncode.config.json` 指向任意路径。

解析顺序（代码事实）：

| 资产 | 顺序 |
|------|------|
| 知识库（主代理工具） | `knowledge_dirs[kind]` → `<cwd>/knowledge/<kind>` → `<exeDir>/knowledge/<kind>` |
| 知识库（worker skill `ncode-kb`） | `NCODE_KB_DIRS` → 容器 `/app/knowledge` → `<cwd>/knowledge` |
| 字典 | `dict_dir` → `<cwd>/tools/dict` → `<exeDir>/tools/dict` |
| 工具集 | 容器内 `/app/tools`；本机走 PATH |

## 开发与测试

```sh
npm test      # node --test（102 项）
npm run check # tsc --noEmit
```

pi monorepo 源码在 `pi/`（MIT，含历史）；ncode 嵌入源在 `pi/packages/coding-agent/src/extensions/ncode/`，`extension/` 为 standalone 镜像，用 `node scripts/sync-extension.mjs` 同步。跑分雷达数据在 `scripts/gen-benchmark-radar.mjs` 顶部，改完重跑生成 SVG。

## 更新日志

### 2026-12-14 · 核心架构升级

- **调度内核**：worker 轮次由墙钟时间限制改为**工具调用预算制**（默认 200 次 + 10 次收尾宽限，第 210 次强制关闭）；预算耗尽由机制注入收尾消息，先落库再收尾。
- **记忆模型**：**会话 resume 替代历史注入**——每资产固定工作区 `ncode-workspaces/run-*/asset-*`，session id 落盘、跨轮续跑原会话；同资产并行增派走独立 lane，不抢占主会话；持久记忆在 ncode.db + brief。
- **巡检机制**：新增 worker 生命周期**事件总线 + 有界事件日志**；`subagent_wait` 支持游标（`after=<next_cursor>`）补读两次等待之间的事件，完成上报不依赖恰好在线等待。
- **提示词三层架构**：`bin/agent/APPEND_SYSTEM.md` 全局约定（查库链、预算语义、反诱饵/反蜜罐 OPSEC）+ `AGENTS.md` 主代理调度纪律 + `AGENTS-worker.md` worker 执行纪律；平台契约独立在 `docker/platform_prompt.md`；`prompts/common/methods.md` 迁移为 `prompts/reference/tools.md`。
- **运行时后端**：镜像同时内置 pi 与 Claude worker 侧车，`NCODE_WORKER_BACKEND` 环境变量运行时切换默认后端；`PLATFORM_PROMPT_HEAD` 把轮次目标/调度策略注入平台提示词头部，免重打包。
- **镜像构建三级拆层**：`ncode-base`（Kali 瘦身层）→ `ncode-data`（knowledge/tools/skills/PostgreSQL 大层，仅资产变更时重建）→ 应用层（秒级重建；`--no-squash` / `--rebuild-data`）。
- **知识检索分档**：`kb_query` / `ncode-kb` 结果按 Python 脚本 → 其它脚本 → 文档三档展示，limit 档内各自生效。
- **数据完整性**：brief 写入改为原子写 + 文件锁；compaction 默认 `autoCompactPercent=85`。
- **工具层**：新增 `web_search`（pi-web-search 扩展，DeepSeek 服务端搜索）。
- **门禁**：scope 热更新（免重启生效），WebUI scope 写入审计留痕。

## 安全与授权使用

- **仅限已获书面授权的渗透测试**；范围以项目 `scope.json` 为准，gov.cn / edu.cn / .mil 永久禁止。
- 门禁由代码强制：硬底线与 blocked 永久拒绝；越界尝试全部审计；绕过门禁的用法不受支持。

## 致谢

本项目站在大量开源工作之上：

- **pi** — Mario Zechner（badlogic）与 earendil-works 团队，MIT License。完整源码与历史见 `pi/`（LICENSE 保留）。Ncode 以扩展形态构建于 pi 之上，并对核心做了少量定制。
- **知识库来源**：[Awesome-POC](https://github.com/0x727/Awesome-POC)、[wy876/POC（wpoc）](https://github.com/wy876/POC)、[Vulnerability-Wiki](https://github.com/Threekiii/Vulnerability-Wiki)、[nuclei-templates](https://github.com/projectdiscovery/nuclei-templates)[fscan](https://github.com/shadow1ng/fscan)、[EHole](https://github.com/EdgeSecurityTeam/EHole)、[metasploit-framework](https://github.com/rapid7/metasploit-framework)，以及 2026 年度公开 PoC 合集（GitHub 扫描收录）；字典来自 [SecLists](https://github.com/danielmiessler/SecLists)。条目级来源见知识库随附的 `scripts/INDEX.md`。以上内容版权归各原作者，Ncode 仅做检索层整合，不随本仓库分发。
- **工具集**：[ysoserial](https://github.com/frohoff/ysoserial)、[JNDIExploit](https://github.com/BE1ea1/JNDIExploit)、[jadx](https://github.com/skylot/jadx)、[apktool](https://github.com/iBotPeaches/Apktool)、[dex2jar](https://github.com/pxb1988/dex2jar)、[Frida](https://github.com/frida/frida)、[dnSpyEx](https://github.com/dnSpyEx/dnSpy)、[de4dot](https://github.com/0xd4d/de4dot)、[ysoserial.net](https://github.com/pwntester/ysoserial.net)、[PHPGGC](https://github.com/ambionics/phpggc)、[php-closure](https://github.com/eilon-avi/php-closure)、[fd](https://github.com/sharkdp/fd)、[ripgrep](https://github.com/BurntSushi/ripgrep)、[Neo-reGeorg](https://github.com/L-codes/Neo-reGeorg)、[OpenJDK 8](https://openjdk.org/projects/jdk8/)、[photon](https://github.com/silvia-odwyer/photon)。均遵循其原始许可证，Ncode 不随本仓库或发行资产分发。

## License

[MIT](LICENSE)。`pi/` 为 MIT 许可的 vendored 源码，版权归其原作者（见 `pi/LICENSE`）。
