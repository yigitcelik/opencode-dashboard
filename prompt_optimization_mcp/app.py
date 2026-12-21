"""
Prompt Optimization & Compression MCP Server

A lightweight Flask-based MCP (Model Control Panel) server that
optimizes and compresses user prompts (English & Turkish) to reduce
token usage while preserving intent.

Endpoints:
    GET  /            -> Server info
    POST /optimize    -> Compress a single prompt
    POST /batch       -> Compress multiple prompts
"""

import json
from flask import Flask, request, jsonify
from compressor import compress_prompt

app = Flask(__name__)


@app.route("/", methods=["GET"])
def index():
    """Basic server info."""
    return jsonify({
        "name": "Prompt Optimization MCP",
        "version": "0.1.0",
        "description": "Reduce token usage by compressing prompts (EN/TR)",
        "endpoints": {
            "GET /": "Server info",
            "POST /optimize": "Compress a single prompt",
            "POST /batch": "Compress multiple prompts",
        }
    })


@app.route("/optimize", methods=["POST"])
def optimize():
    """Compress a single prompt.

    Expected JSON payload:
    {
        "prompt": "User's long prompt here",
        "lang": "auto" | "en" | "tr"  (optional, default auto-detect)
    }

    Returns JSON with:
    - original/prompt, optimized_prompt
    - original/optimized_tokens
    - savings_percent, compression_ratio
    """
    data = request.get_json(silent=True)
    if not data or "prompt" not in data:
        return jsonify({"error": "Missing 'prompt' in JSON payload"}), 400

    prompt = data["prompt"]
    lang = data.get("lang", "auto")  # auto, en, or tr

    optimized, orig_toks, opt_toks, savings = compress_prompt(prompt, lang=lang)

    result = {
        "original_prompt": prompt,
        "optimized_prompt": optimized,
        "original_tokens": orig_toks,
        "optimized_tokens": opt_toks,
        "savings_percent": savings,
        "compression_ratio": round(opt_toks / max(1, orig_toks), 3),
        "lang": lang,
    }
    return jsonify(result)


@app.route("/batch", methods=["POST"])
def batch():
    """Compress multiple prompts at once.

    Expected JSON payload:
    {
        "prompts": ["prompt1", "prompt2", "..."],
        "lang": "auto" | "en" | "tr"  (optional, default auto-detect per prompt)
    }

    Returns list of results with per-prompt savings.
    """
    data = request.get_json(silent=True)
    if not data or "prompts" not in data or not isinstance(data["prompts"], list):
        return jsonify({"error": "Missing or invalid 'prompts' list in JSON payload"}), 400

    prompts = data["prompts"]
    lang = data.get("lang", "auto")  # applied to all if not auto

    results = []
    for p in prompts:
        opt, orig, optok, savings = compress_prompt(p, lang=lang)
        results.append({
            "original_prompt": p,
            "optimized_prompt": opt,
            "original_tokens": orig,
            "optimized_tokens": optok,
            "savings_percent": savings,
        })

    return jsonify({
        "total_processed": len(prompts),
        "results": results,
    })


# For direct running: python app.py
if __name__ == "__main__":
    print("Starting Prompt Optimization MCP Server...")
    print("Visit http://127.0.0.1:5000/ for info")
    app.run(host="127.0.0.1", port=5000, debug=True)