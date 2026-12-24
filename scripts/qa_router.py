#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""小智固定问答路由器（OpenAI 兼容接口）

用法：python qa_router.py
接口：POST http://0.0.0.0:8010/v1/chat/completions
逻辑：先查 qa.json 的固定问答表，命中直接回答；没命中转发给免费大模型兜底。

环境变量：
  QA_FILE        问答表路径，默认同目录 qa.json
  UPSTREAM_BASE  兜底大模型的 OpenAI 兼容地址，例如 https://open.bigmodel.cn/api/paas/v4
  UPSTREAM_KEY   兜底大模型的 API Key
  UPSTREAM_MODEL 兜底模型名，例如 glm-4-flash
  PORT           监听端口，默认 8010
  FUZZY          相似度阈值，默认 0.72（0~1，越高越严格）
  CHUNK          流式输出每块字符数，默认 10
"""
import json
import os
import re
import time
import uuid
import urllib.request
import urllib.error
from difflib import SequenceMatcher
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
QA_FILE = os.environ.get("QA_FILE") or os.path.join(BASE_DIR, "qa.json")
UPSTREAM_BASE = (os.environ.get("UPSTREAM_BASE") or "").rstrip("/")
UPSTREAM_KEY = os.environ.get("UPSTREAM_KEY") or ""
UPSTREAM_MODEL = os.environ.get("UPSTREAM_MODEL") or "glm-4-flash"
PORT = int(os.environ.get("PORT") or 8010)
FUZZY_THRESHOLD = float(os.environ.get("FUZZY") or 0.72)
CHUNK = max(1, int(os.environ.get("CHUNK") or 10))
TIMEOUT = float(os.environ.get("TIMEOUT") or 60)


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, flush=True)


def normalize(text):
    """去掉标点和空白，统一大小写，避免“你好，小智？”和“你好小智”被当成两句。"""
    text = (text or "").strip().lower()
    return re.sub(r"[\s\u3000，。！？、,.!?;；:：\"'“”‘’（）()\[\]【】~～…—\-]+", "", text)


def text_of(content):
    """messages 里的 content 可能是字符串，也可能是多模态数组。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(item.get("text") or "")
        return "".join(parts)
    return ""


def render(answer):
    now = time.localtime()
    return (answer
            .replace("{time}", time.strftime("%H:%M", now))
            .replace("{date}", time.strftime("%Y-%m-%d", now)))


class QA:
    def __init__(self, path):
        self.path = path
        self.mtime = 0
        self.items = []
        self.reload()

    def reload(self):
        with open(self.path, encoding="utf-8") as f:
            data = json.load(f)
        items = []
        for raw in data.get("items", []):
            asks = raw.get("ask") or []
            if isinstance(asks, str):
                asks = [asks]
            keys = [normalize(k) for k in asks]
            keys = [k for k in keys if k]
            if not keys:
                continue
            items.append({
                "keys": keys,
                "answer": raw.get("answer") or "",
                "exact_only": bool(raw.get("exact_only")),
            })
        self.items = items
        self.mtime = os.path.getmtime(self.path)
        log("问答表已加载：%d 条 -> %s" % (len(items), self.path))

    def maybe_reload(self):
        try:
            if os.path.getmtime(self.path) > self.mtime:
                self.reload()
        except OSError:
            pass

    def match(self, text):
        q = normalize(text)
        if not q:
            return None, 0.0
        for item in self.items:                      # 1. 完全相等
            if q in item["keys"]:
                return item, 1.0
        best, score = None, 0.0
        for item in self.items:                      # 2. 包含（长词优先）
            for key in item["keys"]:
                if len(key) >= 2 and key in q:
                    ratio = len(key) / max(len(q), 1)
                    if ratio > score:
                        best, score = item, ratio
        if best:
            return best, score
        for item in self.items:                      # 3. 模糊相似
            if item["exact_only"]:
                continue
            for key in item["keys"]:
                ratio = SequenceMatcher(None, key, q).ratio()
                if ratio > score:
                    best, score = item, ratio
        if best and score >= FUZZY_THRESHOLD:
            return best, score
        return None, score


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    qa = None

    def log_message(self, fmt, *args):
        pass

    # ---------- 工具方法 ----------
    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _start_sse(self):
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

    def _sse(self, payload):
        self.wfile.write((payload if isinstance(payload, bytes) else payload.encode("utf-8")))
        self.wfile.flush()

    # ---------- 路由 ----------
    def do_GET(self):
        if self.path.split("?")[0].rstrip("/") in ("", "/health"):
            self._json(200, {
                "status": "ok",
                "qa_items": len(self.qa.items),
                "upstream_ready": bool(UPSTREAM_BASE and UPSTREAM_KEY),
                "upstream_model": UPSTREAM_MODEL if UPSTREAM_BASE and UPSTREAM_KEY else None,
            })
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0].rstrip("/")
        if not path.endswith("/chat/completions"):
            self._json(404, {"error": "not found"})
            return

        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            self._json(400, {"error": "invalid json"})
            return

        model = req.get("model") or "qa-router"
        stream = bool(req.get("stream"))
        messages = req.get("messages") or []

        user_text = ""
        for message in reversed(messages):
            if message.get("role") == "user":
                user_text = text_of(message.get("content"))
                break

        self.qa.maybe_reload()
        hit, score = self.qa.match(user_text)
        if hit:
            answer = render(hit["answer"])
            log("[命中 %.2f] %s -> %s" % (score, user_text, answer))
            self._answer(answer, stream, model)
        else:
            log("[未命中 %.2f] %s -> 上游 %s" % (score, user_text, UPSTREAM_MODEL))
            self._proxy(req, model)

    # ---------- 固定回答 ----------
    def _answer(self, text, stream, model):
        if not stream:
            self._json(200, {
                "id": "chatcmpl-" + uuid.uuid4().hex,
                "object": "chat.completion",
                "created": int(time.time()),
                "model": model,
                "choices": [{
                    "index": 0,
                    "message": {"role": "assistant", "content": text},
                    "finish_reason": "stop",
                }],
                "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            })
            return

        self._start_sse()
        cid = "chatcmpl-" + uuid.uuid4().hex
        created = int(time.time())

        def chunk(delta, finish=None):
            return {
                "id": cid,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }

        self._sse("data: " + json.dumps(chunk({"role": "assistant", "content": ""}), ensure_ascii=False) + "\n\n")
        for i in range(0, len(text), CHUNK):
            self._sse("data: " + json.dumps(chunk({"content": text[i:i + CHUNK]}), ensure_ascii=False) + "\n\n")
            time.sleep(0.02)
        self._sse("data: " + json.dumps(chunk({}, "stop"), ensure_ascii=False) + "\n\n")
        self._sse("data: [DONE]\n\n")

    # ---------- 转发上游 ----------
    def _proxy(self, req, model):
        stream = bool(req.get("stream"))
        if not (UPSTREAM_BASE and UPSTREAM_KEY):
            self._answer("我还没接上大模型，这个问题我暂时答不了。", stream, model)
            return

        body = dict(req)
        body["model"] = UPSTREAM_MODEL
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(UPSTREAM_BASE + "/chat/completions", data=payload, method="POST")
        request.add_header("Content-Type", "application/json")
        request.add_header("Authorization", "Bearer " + UPSTREAM_KEY)

        try:
            response = urllib.request.urlopen(request, timeout=TIMEOUT)
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "ignore")[:300]
            log("上游 HTTP %s: %s" % (err.code, detail))
            self._answer("大模型服务暂时不可用，稍后再问我吧。", stream, model)
            return
        except Exception as err:
            log("上游连接失败: %s" % err)
            self._answer("网络好像断了，我连不上大模型。", stream, model)
            return

        content_type = response.headers.get("Content-Type") or "text/event-stream"
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while True:
                line = response.readline()
                if not line:
                    break
                self.wfile.write(line)
                self.wfile.flush()
        except Exception as err:
            log("转发中断: %s" % err)
        finally:
            response.close()


def main():
    qa = QA(QA_FILE)
    Handler.qa = qa
    log("QA 路由器已启动：http://0.0.0.0:%d/v1/chat/completions" % PORT)
    log("兜底上游：%s" % (UPSTREAM_BASE or "未配置（未命中时只会说没接上大模型）"))
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("已停止")


if __name__ == "__main__":
    main()
