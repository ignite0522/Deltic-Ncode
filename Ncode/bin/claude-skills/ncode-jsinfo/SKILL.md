---
name: ncode-jsinfo
description: 拉取 JS/HTML 提取 API 端点、绝对 URL、密钥凭据、source map、引用域名
---

# ncode-jsinfo JS 情报提取

脚本：`<本 skill 目录>/jsinfo.py`。信息收集核心原语：拉取目标 JS/HTML，正则提取 API 端点、绝对 URL、疑似密钥/凭据、source map、引用域名；HTML 页面返回 script 引用清单，逐个 `.js` 继续分析。

## 用法

```sh
python3 "$(dirname "$0")/jsinfo.py" <url> [<url2> ...]   # 逗号或空格分隔多目标
cat page.js | python3 "$(dirname "$0")/jsinfo.py" -      # 已下载内容从 stdin 分析
```

- 无 scheme 自动补 `http://`；单请求超时 10s；3MB 截断。
- 发现 source map（`//# sourceMappingURL=xxx.map`）后用 curl 下载 `.map` 还原源码——高价值情报。
- 发现疑似密钥/凭据后逐一验证（curl 带上尝试）。

## 何时用

信息收集阶段拿到前端页面/JS bundle 时；`<script src>` 清单要逐个拼进目标继续跑，直到把站点 JS 全部摸完。
