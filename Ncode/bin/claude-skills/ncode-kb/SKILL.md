---
name: ncode-kb
description: 查询本地渗透知识库（POC/nday/exploit 仓库/技巧），关键词全文检索
---

# ncode-kb 知识库检索

脚本：`<本 skill 目录>/kb.py`，扫 `/app/knowledge` 全库（poc/nday/vuldb/md-docs/api-wordlist/cyberspace/tips/scripts 及根级文件），rg 优先（sidecar 或 PATH）、grep 回退，命中词多的排前；结果按 Python 脚本、其它脚本、文档/数据三档展示，每档最多 limit 条。

## 用法

```sh
python3 "$(dirname "$0")/kb.py" "thinkphp rce" 20
```

- 关键词按空格分词（≥2 字符生效，中文单字也可），全库一次查完（含子目录）。
- 输出按梯队分组：Python 脚本优先，其次其它脚本，最后文档/数据；每档最多 limit 条。用 Read 打开命中文件看全文。

## 命中后怎么用

- `poc/` yaml 是探测级（仅探针/指纹，非利用）；可用 nuclei 批量跑（`nuclei -duc -lfa -j -silent -t knowledge/poc/upstream/chasefires/by-type/rce/poc/<产品> -u <入口>`（无指纹按片扫 `.../by-type/rce`→`sqli`，官方库兜底 `-t knowledge/poc/upstream/official -tags cve`；禁止 `-t` 指向整个 poc 根）），命中后利用细节仍看 `nday/` 对应文档。
- `nday/技法/` 收通用技法（不绑定单一产品）。
- `scripts/` 是可执行 exploit 仓库：单 CVE 目录 `cve-YYYY-NNNN[-slug]/`，通用工具在 `tools/`，多 CVE 合集在 `collections/`；按 CVE 定位先读 `/app/knowledge/scripts/INDEX.md`。

## 何时用

识别到技术栈或组件指纹（版本号、中间件、框架）时**先查库再黑盒**——命中 POC/nday 文档能直接拿到利用路径。字典类需求（rockyou/10k/100k 社工字典）在 `/app/tools/dict/` 下直接引用（本地字典，禁联网下载），不用检索。

本地未命中时用 ncode-ghsearch 检索 GitHub。
