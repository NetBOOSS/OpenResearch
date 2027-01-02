#!/usr/bin/env python3
"""MinerU basic ONNX parsing worker.

The parent process sends one JSON object per line and receives one JSON object
per line on stdout. MinerU and progress logs are kept on stderr.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any


READY = {"type": "ready", "protocol": 1}
IGNORED_BLOCK_TYPES = {"aside_text", "header", "footer", "page_number"}
INLINE_TYPES = {"text", "equation_inline"}


def emit(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def text_of_node(node: Any) -> str:
    if isinstance(node, str):
        return node
    if isinstance(node, list):
        parts: list[str] = []
        for item in node:
            rendered = text_of_node(item)
            if rendered:
                parts.append(rendered)
        if not parts:
            return ""
        if all(isinstance(item, dict) and "index" in item for item in node if item):
            return "\n".join(parts)
        return " ".join(parts)
    if not isinstance(node, dict):
        return ""

    block_type = node.get("type")
    if block_type in IGNORED_BLOCK_TYPES:
        return ""

    content = node.get("content")
    if isinstance(content, str):
        return content
    return text_of_node(content)


def page_texts_from_pages(pages: list[Any]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for page in pages:
        blocks = [block.model_dump() for block in page.blocks]
        paragraphs = [text_of_node(block).strip() for block in blocks]
        text = "\n\n".join(paragraph for paragraph in paragraphs if paragraph)
        result.append({"pageNo": page.page_idx + 1, "text": text})
    result.sort(key=lambda item: item["pageNo"])
    return result


def parse(request: dict[str, Any]) -> dict[str, Any]:
    from mineru.parser import parse as mineru_parse

    path = Path(request["path"])
    page_range = request.get("pages") or "all"
    result = mineru_parse(
        path,
        tier="basic",
        ocr_mode="auto",
        page_range=page_range,
        image_analysis=False,
    )
    return {"type": "parse_done", "id": request["id"], "pages": page_texts_from_pages(result.pages)}


def main() -> None:
    emit(dict(READY))
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as error:
            emit({"type": "fatal", "message": f"invalid JSON: {error}"})
            continue

        request_type = request.get("type")
        if request_type == "shutdown":
            return
        if request_type != "parse":
            emit({"type": "fatal", "message": f"unknown request type: {request_type!r}"})
            continue
        try:
            emit(parse(request))
        except BaseException as error:
            emit(
                {
                    "type": "parse_error",
                    "id": request.get("id", ""),
                    "message": f"{type(error).__name__}: {error}",
                }
            )


if __name__ == "__main__":
    main()
