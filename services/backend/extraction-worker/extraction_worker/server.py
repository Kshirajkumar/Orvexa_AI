"""Persistent warm HTTP/JSON extraction daemon for Node.js -> Python/PaddleOCR IPC.

Loads PaddleOCR once in memory, enforces bounded concurrency, and runs in the same
secret-free isolated environment as the CLI entrypoint.
"""

from __future__ import annotations

import argparse
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from typing import Any

from .cli import _json_default, _worker_error, run_extraction
from .logging_utils import get_logger
from .reconciler_cli import run_reconciliation

logger = get_logger("extraction_worker.server")

MAX_CONCURRENCY = max(1, int(os.environ.get("ORVEXA_WORKER_CONCURRENCY", "2")))
_SEMAPHORE = threading.Semaphore(MAX_CONCURRENCY)
_WORKER_TOKEN = str(os.environ.get("ORVEXA_WORKER_TOKEN") or "")
_ALLOWED_ROOT_VALUE = os.environ.get("ORVEXA_WORKER_ALLOWED_ROOT")
_ALLOWED_ROOT = Path(_ALLOWED_ROOT_VALUE).resolve() if _ALLOWED_ROOT_VALUE else None
MAX_REQUEST_BYTES = 5 * 1024 * 1024


def _is_authorized(handler: "WorkerRequestHandler") -> bool:
    if not _WORKER_TOKEN:
        return False
    supplied_token = str(handler.headers.get("X-ORVEXA-Worker-Token") or "")
    return hmac.compare_digest(supplied_token.encode("utf-8"), _WORKER_TOKEN.encode("utf-8"))


def _is_allowed_input_path(raw_path: Any) -> bool:
    if not isinstance(raw_path, str) or not raw_path or _ALLOWED_ROOT is None:
        return False
    try:
        input_path = Path(raw_path).resolve(strict=True)
        return input_path.is_file() and input_path.is_relative_to(_ALLOWED_ROOT)
    except (OSError, RuntimeError, ValueError):
        return False


def _validated_content_length(raw_length: str | None) -> int | None:
    try:
        length = int(raw_length or "")
    except (TypeError, ValueError):
        return None
    return length if 0 < length <= MAX_REQUEST_BYTES else None


def check_readiness() -> dict[str, Any]:
    missing: list[str] = []
    modules = ["pypdfium2", "pdfplumber", "docx"]
    if os.environ.get("ORVEXA_OCR_ENABLED", "false").lower() == "true":
        modules.extend(["paddle", "paddleocr", "paddlex"])
    for mod in modules:
        try:
            __import__(mod)
        except Exception:
            missing.append(mod)
    rust_loaded = False
    try:
        import orvexa_core_rs  # type: ignore
        rust_loaded = hasattr(orvexa_core_rs, "run_security_gate")
    except Exception:
        rust_loaded = False
    return {
        "status": "ready" if not missing else "unavailable",
        "rust_core": rust_loaded,
        "missing": missing,
    }


class WorkerRequestHandler(BaseHTTPRequestHandler):
    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(120)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, default=_json_default, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            info = check_readiness()
            self._send_json(200 if info["status"] == "ready" else 503, info)
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if not _is_authorized(self):
            self._send_json(401, {"error": "unauthorized"})
            return
        length = _validated_content_length(self.headers.get("Content-Length"))
        if length is None:
            self._send_json(400, {"error": "invalid_request_size"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"error": "invalid_json"})
            return
        if not isinstance(payload, dict):
            self._send_json(400, {"error": "invalid_payload"})
            return

        if self.path == "/extract":
            doc_id = str(payload.get("doc_id") or "")
            client_id = str(payload.get("client_id") or "")
            firm_id = str(payload.get("firm_id") or "")
            fy = str(payload.get("fy") or "2025-26")
            ay = str(payload.get("ay") or "2026-27")
            doc_type = str(payload.get("doc_type") or "general")
            input_path = Path(str(payload.get("input_path") or ""))
            if not _is_allowed_input_path(payload.get("input_path")):
                self._send_json(400, {"error": "invalid_input_path"})
                return
            pdf_password = payload.get("pdf_password")

            with _SEMAPHORE:
                try:
                    result = run_extraction(
                        input_path,
                        doc_id=doc_id,
                        client_id=client_id,
                        firm_id=firm_id,
                        fy=fy,
                        ay=ay,
                        doc_type=doc_type,
                        pdf_password=pdf_password,
                    )
                except Exception as exc:
                    logger.exception("Warm daemon extraction failed doc_id=%s doc_type=%s", doc_id, doc_type)
                    result = _worker_error(
                        exc,
                        doc_id=doc_id,
                        client_id=client_id,
                        firm_id=firm_id,
                        fy=fy,
                        ay=ay,
                    )
            self._send_json(200, result)
            return

        if self.path == "/reconcile":
            input_path = Path(str(payload.get("input_path") or ""))
            if not _is_allowed_input_path(payload.get("input_path")):
                self._send_json(400, {"error": "invalid_input_path"})
                return
            with _SEMAPHORE:
                try:
                    result = run_reconciliation(input_path)
                    self._send_json(200, result)
                except Exception:
                    logger.exception("Warm daemon reconciliation failed")
                    self._send_json(500, {"error": "reconciliation_failed"})
            return

        self._send_json(404, {"error": "not_found"})


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ORVEXA persistent PaddleOCR worker daemon")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ORVEXA_WORKER_PORT", "0")))
    args = parser.parse_args(argv)

    if os.environ.get("ORVEXA_PRELOAD_PADDLE", "false").lower() == "true":
        from .extractors.paddle_ocr import _ENGINE_POOL
        _ENGINE_POOL.get_ocr()

    server = ThreadingHTTPServer((args.host, args.port), WorkerRequestHandler)
    actual_port = server.server_address[1]
    sys.stdout.write(json.dumps({"status": "ready", "host": args.host, "port": actual_port}) + "\n")
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
