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
- 其余（头脑风暴、科研助手）：回一段分片的演示回复。
  带工具的请求（走 pi sidecar）里用户文本带 TOOLNOTE 时，回一次 append_note 的工具调用，
  让科研助手真的去调写工具——界面上会弹「等待你确认」；被拒绝后的那一轮回正文收尾。

译文里那段长网址会触发 Rust 端的「顺着往下写」判定，每段会重问一次：是假上游的副作用，
不是应用的毛病（看日志时别把请求数当段数的两倍来读）。

用法：fake_upstream.py <端口> <请求日志 jsonl>
    python3 src-tauri/examples/fake_upstream.py 24621 /tmp/upstream.jsonl
    cd src-tauri && cargo run --example m5_ui_bridge -- 18002 http://127.0.0.1:24621/v1 fake-model
"""

import json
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


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.endswith("/__stats"):
            body = json.dumps({"ok": True}).encode()
        else:
            body = json.dumps({"object": "list", "data": [{"id": "fake-model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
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
        users = [str(m.get("content") or "") for m in messages if m.get("role") == "user"]
        last_user = users[-1] if users else ""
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
        status = 200
        content = None
        reasoning = None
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
        elif "翻译" in system or "译文" in system:
            kind = "translate"
            content = TRANSLATION
        else:
            kind = "chat"
            content = CHAT
            if not request.get("chat_template_kwargs", {}).get("enable_thinking") is False:
                reasoning = "先想一想"
        # 用户文本里带 TOOLNOTE、而且这一请求带着工具（走 pi sidecar）：回一次 append_note 的
        # 工具调用，让科研助手真的去调写工具——界面上会弹「等待你确认」（验收 2 的原型 page-3）。
        # 这一轮里已经有工具结果（被拒绝过）就不再要工具：回一段正文收尾，免得助手原地打转。
        answered_tool = any(m.get("role") == "tool" for m in messages)
        toolcall = (
            kind == "chat"
            and "TOOLNOTE" in last_user
            and bool(request.get("tools"))
            and not answered_tool
        )
        entry["kind"] = "toolcall" if toolcall else kind
        if toolcall:
            content = "append_note(paper_id=1, page=4)"
        entry["status"] = status
        entry["content"] = content
        if LOG:
            with open(LOG, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        if status != 200:
            self.fail(status, "fake upstream: 命名调用故意失败（FAIL）")
            return
        if stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            frames = frames_of(content or "", reasoning)
            if toolcall:
                arguments = json.dumps(
                    {"paper_id": 1, "page": 4, "content": "这个图的实验设置回头和 5.2 节对照。"},
                    ensure_ascii=False,
                )
                call = {
                    "choices": [
                        {
                            "delta": {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "id": "call_appendnote_1",
                                        "type": "function",
                                        "function": {"name": "append_note", "arguments": arguments},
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

if __name__ == "__main__":
    port = int(sys.argv[1])
    LOG = sys.argv[2] if len(sys.argv) > 2 else ""
    print("fake upstream on %d" % port, flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
