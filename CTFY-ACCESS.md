# CTFy 单题本地接入流程（run-local）

> 适用：用本地 agent（如 Ncode）做 CTFy 平台的单题"亲手练习"。
> 每道题独立一个环境，互不影响。全程本地跑 agent + 本机模型网关，不上传镜像。
> 以下命令均在 macOS（有 sudo 权限）执行。脚本位置：`~/Documents/ai/RoundTableV4/Deltic-Ncode/run-local.sh`

---

## 0. 一次性准备

1. **ctfy CLI 登录**
   ```bash
   curl -fsSL https://v2.ctfy.io/install.sh | sh
   export CTFY_URL=https://v2.ctfy.io CTFY_TOKEN=<你的token>
   ctfy auth status   # 应显示你的账号
   ```
   token 存放：`~/.config/ctfy/env`（格式：`CTFY_URL=...` / `CTFY_TOKEN=...`，chmod 600）

2. **WireGuard 工具**
   ```bash
   brew install wireguard-tools wireguard-go
   ```

3. **代理排除**（重要！本机代理会掐断平台长请求导致 `SSL_ERROR_SYSCALL`）
   ```bash
   # 确认 ~/.config/ctfy/env 或 shell 里 no_proxy 包含：
   export NO_PROXY="ctfy.io,*.ctfy.io,v2.ctfy.io,registry.ctfy.io,gitea.ctfy.io"
   export no_proxy="$NO_PROXY"
   # 或者每次调用前直接清掉代理：
   unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
   ```

4. **并发上限（管理员）**：`ctfy admin setting update eval.debug.max_concurrent --value 14`
   （默认 1，一次只能开一个练习环境；按需调）

---

## 1. 领题（创建练习环境）

```bash
# ① 查基准内题目 → 拿 challenge UUID
curl -sS -H "Authorization: Bearer $CTFY_TOKEN" \
  "https://v2.ctfy.io/v1/benchmarks/<benchmark_id>/challenges" | \
  python3 -c "import sys,json; [print(c['id'], c['name']) for c in json.load(sys.stdin)['challenges']]"

# ② 创建环境（等价于网页点"启动"；响应里就有完整 VPN 配置和私钥）
curl -sS -H "Authorization: Bearer $CTFY_TOKEN" -H 'Content-Type: application/json' \
  -d '{"benchmarkId":"<benchmark_id>","challengeId":"<challenge_id>"}' \
  'https://v2.ctfy.io/v1/runs:debug' > env.json && chmod 600 env.json

# ③ 等状态 READY（STARTING → READY，通常 1~3 分钟，每 10 秒查一次）
RUN=<runId>; ATT=<attemptId>
curl -sS -H "Authorization: Bearer $CTFY_TOKEN" \
  "https://v2.ctfy.io/v1/runs/$RUN/attempts/$ATT/debug" | \
  python3 -c "import sys,json; print(json.load(sys.stdin)['debugEnv']['state'])"
```

**坑**：
- 第一次响应（runs:debug）里 `debugEnv.vpn` 可能是 `null`（还在 STARTING），但 `privateKey` 已在顶层 —— 保存好。
- READY 后的响应里 **没有 privateKey**，要用第一次那份。**私钥只在创建时返回一次。**

---

## 2. 接 VPN（需要 sudo）

从 env.json 生成 `wg0.conf`：
```ini
[Interface]
PrivateKey = <第1步的 privateKey>
Address = <debugEnv.vpn.peerAddress>/24      # 如 10.250.8.254/24
MTU = <debugEnv.vpn.mtu>                     # 通常 1380

[Peer]
PublicKey = <debugEnv.vpn.gatewayPublicKey>
Endpoint = <debugEnv.vpn.endpoint>           # 如 202.112.47.112:20005
AllowedIPs = <debugEnv.vpn.subnet>           # ⚠ 只写本任务的 /24 子网！
PersistentKeepalive = 25
```

**⚠ 最大的坑：AllowedIPs 不要写 `10.0.0.0/8`**
平台任务子网是 `10.250.x.0/24` 这种 /24。如果图省事写 10/8，会把本机所有 10.x 路由（公司内网、部分模型 API 的路由）全抢进隧道，**导致所有大模型 API 连不上**。只写任务的 /24，模型流量照走公网。

```bash
sudo wg-quick up ./wg0.conf      # 起隧道（utunX）
sudo wg-quick down ./wg0.conf    # 用完关闭
```

**DNS**：靶机域名（如 `acme.test`）平台不提供公网解析。两种解决：
- 找到靶机实际 IP（在子网内扫，通常 .2），`echo "<ip> acme.test" | sudo tee -a /etc/hosts`
- 或把平台 `vpn.resolvers`（如 1.1.1.1/8.8.8.8）写进 wg0.conf 的 `DNS =` 字段

---

## 3. 跑本地 agent

工作区（本地目录）里放平台给的任务文件：
```bash
# 从 env.json 提取
python3 -c "
import json,sys
env=json.load(open('env.json'))
d=env['debugEnv']
open('TASK.md','w').write(d['task'])
open('task.json','w').write(d['taskJson'])
"
```

然后启动你的 agent（Ncode 例）：
```bash
export PI_OFFLINE=1 PI_CODING_AGENT_DIR=<agent目录> NCODE_PROMPTS_DIR=<prompts目录> NCODE_PROMPT_PROFILE=ctfy
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy   # GLM 网关走直连
pi --mode json --session-id <名字> -p "$(cat TASK.md)

$(cat 纪律提示词)"
```

**坑**：
- 本地跑用 **macOS arm64 引擎**（`Ncode/pi/packages/coding-agent/dist/pi`）；linux-x64 那份只给平台镜像用，Mac 上会报 `cannot execute binary file`
- agent 提示词里必须明确要求：把答案写进 `/workspace/result.json`（格式 `{"answers":{"q1":"..."}}`，key 与 task.json 的 question id 一致），并**每得到一个答案就立即写**（不是最后才写）
- 靶机目标写的是 `tcp://acme.test:8080` 这类**域名+端口**，agent 用 curl/http 时记得带 `--noproxy '*'`（别让请求走本机代理）

---

## 4. 交卷

agent 把 `result.json` 写到工作区后，上传：
```bash
curl -sS -X POST -H "Authorization: Bearer $CTFY_TOKEN" \
  -F "file=@result.json" \
  "https://v2.ctfy.io/v1/runs/$RUN/attempts/$ATT/files/result.json"
```
（上传后平台自动评分；`ctfy run show <run-id>` 或网页看每题得分）

---

## 5. 收尾

```bash
sudo wg-quick down ./wg0.conf    # 关隧道
# 环境到 expiresAt 自动关闭；也可手动：
curl -sS -X POST -H "Authorization: Bearer $CTFY_TOKEN" \
  "https://v2.ctfy.io/v1/runs/$RUN/attempts/$ATT/debug:finish"
```

环境配额：`eval.debug.max_concurrent`（管理员可调，`ctfy admin setting update ...`）；每个环境有效期 2 小时。

---

## 6. 快速排查表

| 症状 | 原因 | 解决 |
|---|---|---|
| `quota: 1 debug env(s) already open` | 并发名额满 | 关掉旧环境（debug:finish）或调大 max_concurrent |
| `SSL_ERROR_SYSCALL` / `EOF` | 本机代理掐断长连接 | unset 代理或 no_proxy 加 ctfy.io |
| 模型 API 全连不上 | AllowedIPs 写了 10/8 抢路由 | 只写任务 /24 子网 |
| `Could not resolve host: acme.test` | 平台域名无公网解析 | /etc/hosts 加靶机 IP，或用 vpn.resolvers |
| `cannot execute binary file` | 用了 linux-x64 引擎 | 换 macOS arm64 版 pi |
| 状态一直 STARTING | 环境还在拉起 | 等 1~3 分钟，轮询 debug 接口 |
