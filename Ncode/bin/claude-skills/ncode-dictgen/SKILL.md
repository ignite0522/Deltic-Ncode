---
name: ncode-dictgen
description: 按关键词生成社工/弱口令字典与 API 路径字典（多段组合），在线爆破第 0 档
---

# ncode-dictgen 字典生成

脚本：`<本 skill 目录>/dictgen.py`。口令模式：关键词（姓名/公司/域名/项目名/年份）× 常见符号/用户名/弱口令组合，每关键词自动追加首字母大写变体。路径模式：关键词 × 通用路径段的多段组合（平铺系统字典只探根路径，二段组合在此生成）。

## 用法

```sh
# 口令字典（默认模式）
python3 "$(dirname "$0")/dictgen.py" --keywords "公司名,域名,姓名" [--size mini|normal] [--output social-dict.txt]

# API 路径字典（关键词×通用段，多段组合）
python3 "$(dirname "$0")/dictgen.py" --mode paths --keywords "产品名,业务名" [--size mini|normal] [--output path-dict.txt]

# 凭据/配置文件名字典（关键词×凭据词根×扩展名）
python3 "$(dirname "$0")/dictgen.py" --mode files --keywords "服务名,组件名" [--size mini|normal] [--output file-dict.txt]
```

- `--size mini`：口令约 30 条/关键词（快速试探）；路径约 60 行（单段+12 通用段二段组合）。
- `--size normal`：口令约 1100 条/关键词；路径每关键词约 170 行（34 通用段 × `/`、`-`、拼接三形态双向组合）。
- 输出文件直接作为对应场景的爆破字典。

## 何时用

- **口令爆破**：拿到人名/公司名/域名线索时，本 skill 是第 0 档；其后按 `/app/tools/dict/` 下 rockyou → 10k → 100k 逐档升级，不要跳档。
- **API/路径枚举**：指纹出产品名/业务词、**或平铺字典/内网服务爆破已发现的目录名**（如爆出某目录后以该目录名为关键词枚举子路径），先用 `--mode paths` 生成针对性组合字典——**必须评估多段组合**（`产品/功能`、`功能/产品` 形态），平铺字典探不到二级路径；生成后再升到 `knowledge/api-wordlist/` 平铺字典（镜像未随附系统字典层）。
- **文件名爆破**（拿到文件读取原语如 pg_read_file/LFI/目录列举时）：以指纹出的服务/组件名为关键词用 `--mode files` 生成凭据类文件名组合（`服务_credentials.conf` 等形态），配合发现的目录按序尝试。
- 字典一律用本地（本 skill 生成 + `/app/tools/dict/` + `/app/knowledge/api-wordlist/`），禁止联网下载。
