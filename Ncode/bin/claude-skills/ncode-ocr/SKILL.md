---
name: ncode-ocr
description: 用本地 OCR 引擎识别验证码与图片文字（ddddocr 验证码 / tesseract 通用文字）
---

# ncode-ocr 本地识别

脚本：`<本 skill 目录>/ocr.py`，依赖镜像内 python3 + ddddocr/pytesseract/Pillow（Kali 镜像已内置）。

## 用法

```sh
python3 "$(dirname "$0")/ocr.py" <engine> <lang> <图片文件>
# 或管道：curl -s <图片url> | python3 ocr.py <engine> <lang> -
```

- **engine=ddddocr**：验证码（小图，宽≤360 高≤200）专用；大图会抛错。
- **engine=tesseract**：通用文字，lang 默认 eng，中文用 `chi_sim+eng`。
- **engine=auto**：小图先 ddddocr、失败转 tesseract。

## 何时用

优先直接 Read 图片（模型原生识图）。以下情况用本 skill：
- 需要程序化识别大量验证码图片（爆破/注册流程）。
- Read 图片识别不确定，需要本地引擎二次确认。

识别失败的验证码：先确认图片完整（curl 落盘后 file 检查），必要时加预处理（放大/去噪/二值化，PIL 已可用）。
