#!/usr/bin/env python3
"""OCR 引擎脚本（移植自 ncode extension/tools/ocr.ts OCR_PY，单一真源在 ts）。

用法：
  python3 ocr.py <engine> <lang> <图片文件>
  python3 ocr.py <engine> <lang> -          # 图片字节从 stdin 读
engine: auto | ddddocr | tesseract
lang:   tesseract 语言，如 eng、chi_sim+eng

输出：一行 JSON {"text": "...", "engine": "ddddocr|tesseract"}
"""
import base64
import io
import json
import sys


def main():
    engine, lang = sys.argv[1], sys.argv[2]
    src = sys.argv[3]
    if src == "-":
        data = base64.b64decode(sys.stdin.read())
    else:
        with open(src, "rb") as f:
            data = f.read()
    out = {"text": "", "engine": ""}

    def dddd():
        import ddddocr

        return ddddocr.DdddOcr(show_ad=False).classification(data)

    def tess():
        import pytesseract
        from PIL import Image

        return pytesseract.image_to_string(Image.open(io.BytesIO(data)), lang=lang)

    if engine in ("auto", "ddddocr"):
        try:
            from PIL import Image

            w, h = Image.open(io.BytesIO(data)).size
            if engine == "auto" and (w > 360 or h > 200):
                raise RuntimeError("not captcha")
            out["text"] = dddd() or ""
            out["engine"] = "ddddocr"
        except Exception:
            if engine == "ddddocr":
                raise
    if not out["text"] and engine in ("auto", "tesseract"):
        out["text"] = tess() or ""
        out["engine"] = "tesseract"
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
