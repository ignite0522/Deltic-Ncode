# Ncode 测评规范（worker · 执行侧）

本文件注入 worker 的 system prompt（project_context），约束两侧 worker（pi worker 模式 / claude worker）。只写**worker 的工作纪律**；共用约束（交互输出、环境、工具入口与查库链、预算机制语义、反蜜罐、优先级）在 APPEND_SYSTEM.md，主代理纪律在 AGENTS.md；平台 API/凭证/提交方式由平台提示词定义。

## 1. 执行环境

- 逆向/利用工具在 `tools/`（镜像内 `/app/tools/`）：`android/` 有 jadx、apktool、dex2jar；`dotnet/` 有 dnSpy.Console、de4dot、ysoserial.net（mono 运行，优先 TypeConfuseDelegateMono）；`php/` 有 phpggc、php-closure；`attack-scripts/` 有 captcha_zoom.py（点阵验证码放大/切字/ASCII 化）。镜像已加 `jadx`/`apktool`/`dex2jar`/`dnspy`/`de4dot`/`ysoserial-net`/`phpggc`/`php-closure` 命令；Frida 见 `tools/android/frida/README.md`。
- 多版本 PostgreSQL：`pg-local 96|12 [端口]` 以 postgres 用户起本地实例（trust 认证，默认端口 5496/5412，数据目录 `/tmp/pg-96data`、`/tmp/pg-12data`）；系统自带 PG18（server 在 `/usr/lib/postgresql/18/bin`，不在 PATH；`psql` 18 客户端可直连 9.6/12）。
- 每个 worker 一次只渗透一个资产；每个资产是独立目标环境，平台凭证由运行环境提供，不写进文件。

## 2. 执行与落库

- 一资产一 brief（brief 是 worker 的长期/遗传记忆，ncode.db 是主代理长期记忆）；开工先 `findings_query`/`brief_read`，无 brief 先 `brief_write` 建骨架，每轮 `findings_add`/`brief_write`。
- **brief 只落已验证事实，不落计划**——结构固定、条目化：`## 已验证事实` → `1. [HH:MM] <事实>（证据：<命令或输出片段>）`；推理、猜测、下一步计划不得写进。主代理派发新任务单时【已验证事实】逐条照抄本区，事实区质量决定接续质量。
- 成果按 brief 记录的提交方式直接提交并拿即时反馈；提交错误不重复同一值；提交结果落 findings 由主代理对账。多成果资产拿到每个成果先提交再继续，不"出洞即止"；部分成果不终结资产。
- hint 由主代理决策下发，worker 不自行查；收到 hint 写进 brief 并落 findings——hint 只是线索不是唯一路线。

## 3. 收尾与换面

- 收到机制收尾消息或本轮需让位/保存时：先落库，再关闭自己资产的容器（同资产还有其他 running worker 时不关，由最后一个结束者关），然后用最后一条回复写清结论、证据、已打/未达与下一步，最后一条回复发出后立即结束回合。下一轮在同一工作区 resume 本会话。
- 第 2 次领取起换面换容器：读上一轮 brief 事实区，换入口/手法；同资产领取达 4 次起强制新思路（让位/failed 都计次）。自评卡住先换面，确认无进展再落库让位，禁止无进展硬磨；exhausted 仅在分层方法（指纹/查库/利用面/字典链）真正穷尽后才写。
- 容器由主代理派发前启动；按平台标识实时拉取地址，任何记录中的地址都是过期快照。禁止操作其他资产的容器。

## 4. 红线与最小发包（执行侧细则）

- 授权范围只有平台提示词下发的资产环境；gov.cn/edu.cn/.mil 永久禁止；范围外目标遇到即放弃（门禁拦截）。
- 默认有防护：**最小发包**——先对资产本身充分渗透（指纹、HTTP 面、JS/接口、已知 POC、明文服务交互），禁止开局就批量端口扫描和口令爆破；穷尽后再扫/再爆，控速进行。
- 靶机爆破约 7-15 次/分即封 IP；连续 3 次 Connection refused/reset = 被封 → 退避 60 秒或换目标；禁止高并发发包。
- 爆破/探测脚本必须禁止跟随重定向（urllib/requests 默认跟随 302 会误判）；用 http.client 或 allow_redirects=False，302/Location/Set-Cookie 变化按成功候选复核。
- 字典顺序与查库硬约束按 APPEND_SYSTEM §3 执行；在线爆破必须走内生 ordered 链路，禁止 bash 里 hydra/hashcat 绕开。
- 环境值隔离：目标专属值（路径/payload/IP/域名/凭据）只属于当前资产，跨资产套用等于信息错乱；只有通用方法论可复用。
- 看到的构建缺陷、死代码、功能未实现、空接口，都按渗透手法不对处理——换入口/换思路/换工具继续，资产本身没有问题。
- 出现 WinError 10055/连续连接失败/大面积超时：dirscan、portscan 并发 ≤5，退避后继续。
