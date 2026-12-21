"""
Prompt Optimization & Compression MCP Server

Dependency-free (Python standard library only) HTTP server that compresses
English and Turkish prompts to reduce token usage while preserving intent.

Endpoints:
    GET  /            -> Server info
    POST /optimize    -> Compress a single prompt
    POST /batch       -> Compress multiple prompts
"""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from compressor import compress_prompt

HOST = "127.0.0.1"
PORT = 5050


class PromptOptimizationHandler(BaseHTTPRequestHandler):
    server_version = "PromptOptimizationMCP/0.2.0"

    def _send(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {}

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/":
            return self._send(200, {
                "name": "Prompt Optimization MCP",
                "version": "0.2.0",
                "description": "Reduce token usage by compressing prompts (EN/TR)",
                "endpoints": {
                    "GET /": "Server info",
                    "POST /optimize": "Compress a single prompt",
                    "POST /batch": "Compress multiple prompts",
                },
            })
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        data = self._read_json()

        if path == "/optimize":
            prompt = data.get("prompt")
            if not isinstance(prompt, str) or not prompt:
                return self._send(400, {"error": "Missing 'prompt' in JSON payload"})
            lang = data.get("lang", "auto")
            optimized, orig_toks, opt_toks, savings = compress_prompt(prompt, lang=lang)
            return self._send(200, {
                "original_prompt": prompt,
                "optimized_prompt": optimized,
                "original_tokens": orig_toks,
                "optimized_tokens": opt_toks,
                "savings_percent": savings,
                "compression_ratio": round(opt_toks / max(1, orig_toks), 3),
                "lang": lang,
            })

        if path == "/batch":
            prompts = data.get("prompts")
            if not isinstance(prompts, list):
                return self._send(400, {"error": "Missing or invalid 'prompts' list in JSON payload"})
            lang = data.get("lang", "auto")
            results = []
            for prompt in prompts:
                optimized, orig_toks, opt_toks, savings = compress_prompt(prompt, lang=lang)
                results.append({
                    "original_prompt": prompt,
                    "optimized_prompt": optimized,
                    "original_tokens": orig_toks,
                    "optimized_tokens": opt_toks,
                    "savings_percent": savings,
                })
            return self._send(200, {"total_processed": len(prompts), "results": results})

        return self._send(404, {"error": "not found"})

    def log_message(self, fmt, *args):
        # Dashboard already logs MCP lifecycle; keep per-request logs quiet.
        pass


if __name__ == "__main__":
    print("Starting Prompt Optimization MCP Server...")
    print(f"Visit http://{HOST}:{PORT}/ for info")
    ThreadingHTTPServer((HOST, PORT), PromptOptimizationHandler).serve_forever()
