# 知识库根目录

`kb_query` 工具与 worker 的 ncode-kb skill 检索此目录全部子目录。**批量知识资产不随源码仓分发**，放入对应子目录即可被识别（见根 README「发行资产与目录结构」）。

| 子目录 | 内容 |
|---|---|
| `poc/` | POC 文档：受影响版本、公开来源、验证要点 |
| `nday/` | 漏洞情报卡：指针化记录公开来源（仓库/文章/公告） |
| `md-docs/` | 通用方法论文档 |
| `api-wordlist/` | API 路径词表（dirscan 缺省字典之一） |
| `cyberspace/` | 测绘语法与空间引擎用法 |
| `tips/` | 实战技巧笔记 |
| `scripts/` | 公开 exploit 脚本归档（附 `INDEX.md` 来源索引） |
| `fingerprint/` | 指纹规则 `fingerprints.jsonl`（fscan/EHole 派生，社区公开成果） |

每个子目录的 `README.md` 说明格式与示例；`sample-*` 文件是格式示例，可随意替换。
