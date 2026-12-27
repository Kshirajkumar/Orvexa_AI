"""Bridge to the compiled Rust core (`orvexa_core_rs`) with pure-Python fallback."""

from __future__ import annotations

import logging
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable, Optional

from . import PIPELINE_VERSION
from .classifier import ClassificationResult, classify_document as _py_classify_document, is_garbled_text as _py_is_garbled
from .extractors.ais_json import extract_ais_json as _py_extract_ais_json
from .extractors.tabular import extract_csv_records as _py_extract_csv, extract_excel_records as _py_extract_excel
from .reconciler import reconcile_client_case as _py_reconcile_client_case
from .security_gate import SecurityGateError, run_security_gate as _py_run_security_gate

_LOGGER = logging.getLogger(__name__)

try:
    import orvexa_core_rs as _rs  # type: ignore
    HAS_RUST_CORE = hasattr(_rs, "run_security_gate")
except Exception:
    _rs = None
    HAS_RUST_CORE = False


def run_security_gate(
    file_path: Path,
    *,
    clamav_bin: str = "",
    scanner: Optional[Callable[[bytes], Any]] = None,
    require_scanner: bool = False,
) -> tuple[str, bytes]:
    if HAS_RUST_CORE and scanner is None:
        try:
            mime, raw_bytes = _rs.run_security_gate(
                str(file_path),
                clamav_bin or None,
                require_scanner,
                100,
            )
            return mime, bytes(raw_bytes)
        except ValueError as exc:
            msg = str(exc)
            code, _, detail = msg.partition(":")
            raise SecurityGateError(code or "SECURITY_GATE_FAILED", detail or msg) from exc
        except Exception as exc:
            _LOGGER.warning("Rust security gate failed; using Python fallback: %s", exc)
            return _py_run_security_gate(file_path, scanner=scanner, require_scanner=require_scanner)
    return _py_run_security_gate(file_path, scanner=scanner, require_scanner=require_scanner)


def is_garbled_text(text: str) -> bool:
    if HAS_RUST_CORE:
        try:
            return bool(_rs.is_garbled_text(text))
        except Exception as exc:
            _LOGGER.warning("Rust garbled-text check failed; using Python fallback: %s", exc)
    return _py_is_garbled(text)


def classify_document(
    *,
    mime: str,
    data: bytes,
    filename: str = "",
    text_sample: str = "",
    declared_doc_type: Optional[str] = None,
) -> ClassificationResult:
    if HAS_RUST_CORE:
        try:
            res = _rs.classify_document(mime, data, filename, text_sample, declared_doc_type)
            return ClassificationResult(
                doc_type=res["doc_type"],
                confidence=float(res["confidence"]),
                route_tier=res["route_tier"],
                needs_review=bool(res["needs_review"]),
                is_aadhaar_card=bool(res["is_aadhaar_card"]),
                text_garbled=bool(res["text_garbled"]),
                reasons=list(res["reasons"]),
            )
        except Exception as exc:
            _LOGGER.warning("Rust document classifier failed; using Python fallback: %s", exc)
    return _py_classify_document(
        mime=mime,
        data=data,
        filename=filename,
        text_sample=text_sample,
        declared_doc_type=declared_doc_type,
    )


def extract_ais_json(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "ais_json",
) -> list[dict[str, Any]]:
    if HAS_RUST_CORE:
        try:
            return list(_rs.extract_ais_json(data, doc_id, client_id, firm_id, fy, ay, doc_type, PIPELINE_VERSION))
        except Exception as exc:
            _LOGGER.warning("Rust AIS JSON extractor failed; using Python fallback: %s", exc)
    return [
        r.to_dict()
        for r in _py_extract_ais_json(data, doc_id=doc_id, client_id=client_id, firm_id=firm_id, fy=fy, ay=ay, doc_type=doc_type)
    ]


def extract_csv_records(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "bank_statement",
) -> list[dict[str, Any]]:
    if HAS_RUST_CORE:
        try:
            return list(_rs.extract_csv_records(data, doc_id, client_id, firm_id, fy, ay, doc_type, PIPELINE_VERSION))
        except Exception as exc:
            _LOGGER.warning("Rust CSV extractor failed; using Python fallback: %s", exc)
    return [
        r.to_dict()
        for r in _py_extract_csv(data, doc_id=doc_id, client_id=client_id, firm_id=firm_id, fy=fy, ay=ay, doc_type=doc_type)
    ]


def extract_excel_records(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "bank_statement",
) -> list[dict[str, Any]]:
    if HAS_RUST_CORE:
        try:
            return list(_rs.extract_excel_records(data, doc_id, client_id, firm_id, fy, ay, doc_type, PIPELINE_VERSION))
        except Exception as exc:
            _LOGGER.warning("Rust spreadsheet extractor failed; using Python fallback: %s", exc)
    return [
        r.to_dict()
        for r in _py_extract_excel(data, doc_id=doc_id, client_id=client_id, firm_id=firm_id, fy=fy, ay=ay, doc_type=doc_type)
    ]


def reconcile_client_case(
    *,
    fy: str,
    profile_pan: Optional[str] = None,
    profile_name: Optional[str] = None,
    documents: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if HAS_RUST_CORE:
        try:
            import json
            return list(_rs.reconcile_client_case(fy, json.dumps(documents), profile_pan, profile_name, 0.85))
        except Exception as exc:
            _LOGGER.warning("Rust reconciliation failed; using Python fallback: %s", exc)
    return [
        asdict(f)
        for f in _py_reconcile_client_case(fy=fy, profile_pan=profile_pan, profile_name=profile_name, documents=documents)
    ]
