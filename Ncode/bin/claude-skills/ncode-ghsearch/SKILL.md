---
name: ncode-ghsearch
description: GitHub 检索漏洞情报（POC 仓库/advisory issue），本地知识库未命中时的互联网兜底
---

# ncode-ghsearch GitHub 情报检索

本地知识库（ncode-kb）未命中时的兜底。仅用于情报检索，不用于访问测试目标。

## 用法

```sh
# 搜 POC/工具仓库（默认）
curl -sS -H "Accept: application/vnd.github+json" \
  ${NCODE_GITHUB_TOKEN:+-H "Authorization: Bearer $NCODE_GITHUB_TOKEN"} \
  "https://api.github.com/search/repositories?q=<URL编码的搜索词>&per_page=10&sort=updated"

# 搜 advisory/漏洞讨论
curl -sS -H "Accept: application/vnd.github+json" \
  ${NCODE_GITHUB_TOKEN:+-H "Authorization: Bearer $NCODE_GITHUB_TOKEN"} \
  "https://api.github.com/search/issues?q=<URL编码的搜索词>&per_page=10&sort=updated"
```

从 JSON 响应的 `items[]` 提炼 `full_name`/`html_url`/`stars`/`description`（repos）或 `title`/`html_url`/`state`（issues）。

## 说明

- 搜索词用 CVE 编号或"组件名 + 漏洞类型"，需 URL 编码（`curl -G --data-urlencode "q=..."` 更省事）。
- 环境变量 `NCODE_GITHUB_TOKEN` 存在时自动带认证头；未配置限速 10 次/分钟，收到 403/429 等待后重试。
- 容器可能无外网：先用 `curl -sS --max-time 5 -o /dev/null -w '%{http_code}' https://api.github.com` 预检，不通就转回本地知识库与手头材料分析。
