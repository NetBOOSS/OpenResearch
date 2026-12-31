#!/usr/bin/env python3
"""本地的假上游（联调桥取证用；不联网、不花钱、不碰真实 Key）。配套同目录的 m5_ui_bridge.rs。

OpenAI 兼容：POST */chat/completions、GET */models。按请求体里的提示词分支：

- 目录命名（system 里有「目录命名助手」）：看用户文本里的记号——
  带 LONG  → 回一个超过 10 个汉字的名字（验 Rust 端收口到 ≤10 字）
  带 QUOTE → 回带引号和解释的名字（验清洗）
  带 EMPTY → 回空串（验兜底名）
  带 FAIL  → 回 HTTP 500（验调用失败不拦流程）
  其余     → 回「注意力机制」（正常路径）
- 划选翻译 / 整篇翻译：回一段带长 URL 的演示译文（给布局施压）。
- 知识图谱抽取（system 里有「抽取知识图谱三元组」，四期 M1）：从片段里挑首字母大写的词两两配对，
  回几条「使用」关系的紧凑 JSON（v0.4.7 知识手动抽取取证：图谱要真能落库）。
- 脉络要点（system 里有「论文阅读助手」，五期 E-2）：回一节的小结与一条要点，文字取自第 1 段原文
  （防编造校验要它落得到来源段）。这两种请求都记 kind=kg / digest，取证按 kind 数请求。
- 其余（头脑风暴、科研助手）：回一段分片的演示回复。
  带工具的请求（走 pi sidecar）里用户文本带 TOOLNOTE / TOOLIMPORT / TOOLSEARCH 记号时，回一次对应的
  工具调用（append_note / import_papers / search_academic），让科研助手真的去调工具——执行前要不要
  弹「等待你确认」由会话的权限档定（三期 R5-A/A4）；被拒绝后的那一轮回正文收尾。TOOLIMPORT 那一条的
  pdf_url 指回本假上游的 GET /pdf（样本 PDF）：入库真的下载、真的进临时库，不出网。
- 带图片的请求（三期 R5-A/A3）：照常回正文。最后一条 user 消息里既有图片、文本里又带
  IMGFAIL 记号时，回 HTTP 400「image content is not supported by this model」——像一个不支持
  图片的服务端，验主应用「去掉图、只按文字重问」。请求日志里的图片只记格式、base64 长度
  和摘要（sha256 前 12 位），不记正文。

译文里那段长网址会触发 Rust 端的「顺着往下写」判定，每段会重问一次：是假上游的副作用，
不是应用的毛病（看日志时别把请求数当段数的两倍来读）。

用法：fake_upstream.py <端口> <请求日志 jsonl>
    python3 src-tauri/examples/fake_upstream.py 24621 /tmp/upstream.jsonl
    cd src-tauri && cargo run --example m5_ui_bridge -- 18002 http://127.0.0.1:24621/v1 fake-model

第三个参数（可选）是一份「按原文给译文」的脚本（JSON 数组，每项 {contains, reply}）：整篇翻译的
请求里原文含 contains 的，回 reply（第一条命中的算）；都不含的照旧回演示译文。给取证用：某几段
（标题、脚注、公式旁的句子）要像真模型回的样子，才看得出排版。
"""

import hashlib
import json
import os
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TRANSLATION = (
    "演示译文：这一段讲的是自注意力机制把序列里的每个位置都映射到同一组键、值上，"
    "长依赖不再受循环步数限制。参考 https://example.org/a/very/long/unbroken/url/"
    "that/should/wrap/inside/the/card/0123456789/0123456789 以及超长英文串"
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ 结束。"
)

CHAT = (
    "先说结论：这几篇文献可以按「注意力怎么算」分成两条线。\n\n"
    "1. **一条线做全局注意力**：每层每个位置都看全序列，效果最好、代价是平方级的显存。\n"
    "2. **另一条线做稀疏或线性注意力**：把每步的计算压到线性，换来一点精度。\n\n"
    "建议先读 Vaswani 等人的 *Attention Is All You Need*，再读 Linformer 那篇做对照。\n\n"
    "相关的综述可以看 https://example.org/survey/attention/variants/2024/a/very/long/link "
    "和 SUPERCALIFRAGILISTICEXPIALIDOCIOUSLONGTOKEN 这种不换行的英文串。"
)


def frames_of(text, reasoning=None):
    """把一段文字切成 SSE 帧：每帧 6 个字符。"""
    out = []
    if reasoning:
        out.append(
            'data: {"choices":[{"delta":{"reasoning_content":"%s"},"finish_reason":null}]}\n\n'
            % reasoning
        )
    for start in range(0, len(text), 6):
        piece = json.dumps(text[start : start + 6], ensure_ascii=False)
        out.append('data: {"choices":[{"delta":{"content":%s},"finish_reason":null}]}\n\n' % piece)
    out.append('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
    out.append("data: [DONE]\n\n")
    return out


# 用户文本里的记号 → 回哪一次工具调用（联调取证用，见 Handler.do_POST）。append_note 写的是 1 号
# 文献的第 4 页：取证前先往临时库里导入一篇（overflow/permissionFlow.test.ts 开头做）。import 的那一条
# 指回本假上游的 /pdf（__UPSTREAM__ 运行时换成 http://127.0.0.1:<端口>）：入库真的下载，不出本机。
# search 的那一次只在「完全访问」档会真的放行——放行之后 sidecar 会真的出网检索一次（公开的学术
# 检索 API）；sidecar 起在干净环境里，主应用这头的代理环境变量传不进去，拦不在本机。
TOOLCALLS = {
    "TOOLNOTE": {
        "id": "call_appendnote_1",
        "name": "append_note",
        "arguments": {"paper_id": 1, "page": 4, "content": "这个图的实验设置回头和 5.2 节对照。"},
    },
    "TOOLIMPORT": {
        "id": "call_importpapers_1",
        "name": "import_papers",
        "arguments": {
            "items": [
                {
                    "title": "A Very New Paper",
                    "authors": "Someone et al.",
                    "year": 2026,
                    "source": "arxiv",
                    # 指回这个假上游自己的 /pdf（样本 PDF）：入库真的下载、真的进临时库，不出网。
                    "pdf_url": "__UPSTREAM__/pdf",
                }
            ]
        },
    },
    "TOOLSEARCH": {
        "id": "call_searchacademic_1",
        "name": "search_academic",
        "arguments": {"source": "openalex", "query": "attention is all you need", "limit": 3},
    },
}


def describe_image(url):
    """一张 data URL 形态的图片 → 日志里的样子：格式、base64 长度、摘要。不记正文。"""
    payload = url.split(",", 1)[1] if "," in url else ""
    mime = url[5:].split(";", 1)[0] if url.startswith("data:") else ""
    return {
        "mime": mime,
        "chars": len(payload),
        "sha256": hashlib.sha256(payload.encode()).hexdigest()[:12],
    }


def text_and_images(content):
    """一条 user 消息的 content → (文字, 图片描述)。

    字符串照用；数组是 OpenAI 兼容的 content 形态（三期 R5-A/A3 带图的提问）：文字块拼起来，
    image_url 块（data URL）只留格式、长度与摘要。
    """
    if isinstance(content, str):
        return content, []
    texts, images = [], []
    for part in content or []:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text":
            texts.append(str(part.get("text") or ""))
        elif part.get("type") == "image_url":
            images.append(describe_image(str((part.get("image_url") or {}).get("url") or "")))
    return "\n".join(texts), images


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.endswith("/pdf"):
            # import_papers 下载用的样本 PDF：TOOLIMPORT 记号那一条的 pdf_url 指回这里，
            # 入库真的下载、真的进临时库，不出网。
            with open(FIXTURE_PDF, "rb") as handle:
                body = handle.read()
            content_type = "application/pdf"
        elif self.path.endswith("/__stats"):
            body = json.dumps({"ok": True}).encode()
            content_type = "application/json"
        else:
            body = json.dumps({"object": "list", "data": [{"id": "fake-model"}]}).encode()
            content_type = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def fail(self, status, text):
        body = json.dumps({"error": {"message": text}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Connection", "close")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            request = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            request = {}
        messages = request.get("messages") or []
        system = " ".join(
            str(m.get("content") or "") for m in messages if m.get("role") == "system"
        )
        users = [text_and_images(m.get("content")) for m in messages if m.get("role") == "user"]
        last_user = users[-1][0] if users else ""
        last_images = users[-1][1] if users else []
        image_count = sum(len(images) for _, images in users)
        stream = bool(request.get("stream"))
        entry = {
            "t": time.strftime("%H:%M:%S"),
            "path": self.path,
            "stream": stream,
            "model": request.get("model"),
            "tools": len(request.get("tools") or []),
            "system": system[:60],
            "user": last_user[:120],
        }
        if image_count > 0:
            entry["images"] = {"inLastUser": last_images, "total": image_count}
        status = 200
        content = None
        reasoning = None
        error_text = "fake upstream: 命名调用故意失败（FAIL）"
        if "目录命名助手" in system:
            kind = "name"
            if "FAIL" in last_user:
                status = 500
            elif "LONG" in last_user:
                content = "这是一个明显超过十个汉字上限的超长目录名称示例文本"
            elif "QUOTE" in last_user:
                content = "「注意力机制」（供参考）"
            elif "EMPTY" in last_user:
                content = ""
            else:
                content = "注意力机制"
        elif "抽取知识图谱三元组" in system:
            kind = "kg"
            # 片段里首字母大写的词（方法 / 模型 / 数据集名的样子）按出现顺序去重，两两配成「使用」关系。
            words = []
            for word in re.findall(r"\b[A-Z][A-Za-z0-9\-]{2,}\b", last_user):
                if word not in words:
                    words.append(word)
            triples = []
            for at in range(0, min(len(words) - 1, 6), 2):
                if words[at] != words[at + 1]:
                    triples.append(
                        {"s": words[at], "zs": "", "p": "使用", "o": words[at + 1], "zo": "", "c": 0.9}
                    )
            content = json.dumps({"t": triples}, ensure_ascii=False)
        elif "论文阅读助手" in system:
            kind = "digest"
            # 用户段第一行是「节标题：…」，其余是「[n] 段落」；要点文字取第 1 段的前 30 个字（出自来源段）。
            lines = [line for line in last_user.split("\n") if line.strip()]
            title = lines[0].replace("节标题：", "").strip() if lines else ""
            first = next((line.split("] ", 1)[1] for line in lines if line.startswith("[")), "")
            content = json.dumps(
                {"s": f"本节小结：{first[:20]}", "p": [{"t": first[:30], "n": 1}]},
                ensure_ascii=False,
            )
            entry["title"] = title[:40]
        elif "翻译" in system or "译文" in system:
            kind = "translate"
            content = TRANSLATION
            scripted = next((rule for rule in SCRIPT if rule["contains"] in last_user), None)
            if scripted is not None:
                content = scripted["reply"]
                entry["script"] = scripted["contains"][:40]
        else:
            kind = "chat"
            content = CHAT
            if not request.get("chat_template_kwargs", {}).get("enable_thinking") is False:
                reasoning = "先想一想"
        # 最后一条 user 消息带了图、文本里又有 IMGFAIL 记号（三期 R5-A/A3）：像不支持图片的服务端
        # 一样回 400。主应用据此去掉图重问——重问的那一个请求里没有图，走下面的正常分支。
        if kind == "chat" and last_images and "IMGFAIL" in last_user:
            kind = "imgfail"
            status = 400
            content = None
            reasoning = None
            error_text = "image content is not supported by this model"
        # 用户文本里带记号、而且这一请求带着工具（走 pi sidecar）：回一次对应的工具调用，让科研助手
        # 真的去调工具。TOOLNOTE → append_note（界面上会不会弹「等待你确认」看会话的权限档，验收 2
        # 的原型 page-3）；TOOLIMPORT → import_papers（一条没有下载地址的条目，入库不下载任何东西）；
        # TOOLSEARCH → search_academic（三期 R5-A/A4：联网检索的闸）。
        # 这一轮里已经有工具结果（被拒绝过）就不再要工具：回一段正文收尾，免得助手原地打转。
        answered_tool = any(m.get("role") == "tool" for m in messages)
        marker = next((name for name in TOOLCALLS if name in last_user), None)
        toolcall = (
            kind == "chat"
            and marker is not None
            and bool(request.get("tools"))
            and not answered_tool
        )
        entry["kind"] = "toolcall" if toolcall else kind
        if marker is not None:
            entry["marker"] = marker
        if toolcall:
            content = "%s(...)" % TOOLCALLS[marker]["name"]
        entry["status"] = status
        entry["content"] = content
        if LOG:
            with open(LOG, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        if status != 200:
            self.fail(status, error_text)
            return
        if stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            frames = frames_of(content or "", reasoning)
            if toolcall:
                tool = TOOLCALLS[marker]
                # 工具参数里的 __UPSTREAM__ 换成本假上游的地址（pdf_url 指回自己的 /pdf）。
                arguments = json.dumps(tool["arguments"], ensure_ascii=False).replace(
                    "__UPSTREAM__", "http://127.0.0.1:%d" % PORT
                )
                call = {
                    "choices": [
                        {
                            "delta": {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "id": tool["id"],
                                        "type": "function",
                                        "function": {"name": tool["name"], "arguments": arguments},
                                    }
                                ]
                            },
                            "finish_reason": None,
                        }
                    ]
                }
                frames = [
                    "data: " + json.dumps(call, ensure_ascii=False) + "\n\n",
                    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
                    "data: [DONE]\n\n",
                ]
            for frame in frames:
                self.wfile.write(frame.encode())
                self.wfile.flush()
                time.sleep(0.02)
            return
        message = {"role": "assistant", "content": content}
        if reasoning:
            message["reasoning_content"] = reasoning
        body = json.dumps({"choices": [{"message": message, "finish_reason": "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


LOG = ""
PORT = 0
SCRIPT = []
# GET /pdf 给的样本 PDF（与单测用的同一份）：路径相对本文件。
FIXTURE_PDF = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tests", "fixtures", "1706.03762.pdf")

if __name__ == "__main__":
    port = int(sys.argv[1])
    PORT = port
    LOG = sys.argv[2] if len(sys.argv) > 2 else ""
    if len(sys.argv) > 3:
        with open(sys.argv[3], encoding="utf-8") as handle:
            SCRIPT = json.load(handle)
    print("fake upstream on %d" % port, flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
