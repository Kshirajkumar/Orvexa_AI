"""Pure file-in -> JSON-out CLI entrypoint for the isolated extraction worker."""

import argparse
from dataclasses import asdict
from datetime import date, datetime
from decimal import Decimal
import json
import os
from pathlib import Path
import sys
from typing import Any, Optional

from . import PIPELINE_VERSION
from .classifier import classify_document
from .extractors.ais_json import extract_ais_json
from .extractors.digital_pdf import PdfPasswordRequiredError, extract_digital_pdf
from .extractors.docx_txt import extract_docx_records, extract_txt_records
from .extractors.paddle_ocr import extract_ocr
from .extractors.tabular import extract_csv_records, extract_excel_records
from .logging_utils import get_logger
from .security_gate import SecurityGateError, run_security_gate, scan_with_clamav

logger = get_logger("extraction_worker.cli")


def _json_default(value: Any) -> Any:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _worker_error(exc: Exception, *, doc_id: str, client_id: str, firm_id: str, fy: str, ay: str) -> dict[str, Any]:
    code = "WORKER_FAILED"
    if isinstance(exc, (ImportError, ModuleNotFoundError)):
        code = "WORKER_DEPENDENCY_MISSING"
    elif isinstance(exc, ValueError):
        code = "INVALID_DOCUMENT"
    elif isinstance(exc, OSError):
        code = "TEMPORARY_ENGINE_FAILURE"
    safe_messages = {
        "WORKER_DEPENDENCY_MISSING": "The extraction worker is missing a required dependency.",
        "INVALID_DOCUMENT": "The document could not be processed as a supported file.",
        "TEMPORARY_ENGINE_FAILURE": "The extraction engine failed temporarily; retry is safe.",
        "WORKER_FAILED": "The extraction worker failed before producing a result.",
    }
    return {
        "pipeline_version": PIPELINE_VERSION,
        "doc_id": doc_id,
        "client_id": client_id,
        "firm_id": firm_id,
        "fy": fy,
        "ay": ay,
        "pipeline_state": "FAILED_RETRYABLE" if code == "TEMPORARY_ENGINE_FAILURE" else "FAILED",
        "error": {
            "code": code,
            "message": safe_messages[code],
            "retryable": code == "TEMPORARY_ENGINE_FAILURE",
            "exception_type": type(exc).__name__,
        },
        "records": [],
    }


def run_extraction(
    input_path: Path,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "general",
    text_sample: str = "",
    pdf_password: Optional[str] = None,
) -> dict[str, Any]:
    """Run intake security gate, rule classification, and Tier 0/1 extraction."""
    logger.info("Processing doc_id=%s stage=INTAKE", doc_id)
    clamav_bin = os.environ.get("ORVEXA_CLAMAV_BIN", "").strip()
    require_malware_scan = os.environ.get("ORVEXA_REQUIRE_MALWARE_SCAN", "false").lower() == "true"
    scanner = (lambda payload: scan_with_clamav(payload, clamav_bin)) if clamav_bin else None
    try:
        mime, data = run_security_gate(
            input_path,
            scanner=scanner,
            require_scanner=require_malware_scan,
        )
    except SecurityGateError as exc:
        logger.warning("Quarantined doc_id=%s code=%s", doc_id, exc.code)
        return {
            "pipeline_version": PIPELINE_VERSION,
            "doc_id": doc_id,
            "client_id": client_id,
            "firm_id": firm_id,
            "fy": fy,
            "ay": ay,
            "doc_type": doc_type,
            "pipeline_state": "QUARANTINED",
            "error": {"code": exc.code, "message": exc.message},
            "records": [],
        }

    pdf_records = []
    pdf_password_error = None
    classification_text = text_sample
    if mime == "application/pdf":
        try:
            pdf_records, classification_text = extract_digital_pdf(
                data,
                doc_id=doc_id,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                doc_type=doc_type,
                password=pdf_password,
            )
        except PdfPasswordRequiredError as exc:
            pdf_password_error = exc

    classification = classify_document(
        mime=mime,
        data=data,
        filename=input_path.name,
        text_sample=classification_text,
        declared_doc_type=doc_type,
    )
    if classification.is_aadhaar_card:
        logger.warning("Blocked Aadhaar upload doc_id=%s", doc_id)
        return {
            "pipeline_version": PIPELINE_VERSION,
            "doc_id": doc_id,
            "client_id": client_id,
            "firm_id": firm_id,
            "fy": fy,
            "ay": ay,
            "doc_type": classification.doc_type,
            "pipeline_state": "QUARANTINED",
            "classification": asdict(classification),
            "error": {"code": "AADHAAR_UPLOAD_BLOCKED", "message": "Full Aadhaar card uploads are not permitted."},
            "records": [],
        }

    if pdf_password_error:
        logger.info("Password required for doc_id=%s", doc_id)
        return {
            "pipeline_version": PIPELINE_VERSION,
            "doc_id": doc_id,
            "client_id": client_id,
            "firm_id": firm_id,
            "fy": fy,
            "ay": ay,
            "mime": mime,
            "doc_type": classification.doc_type,
            "pipeline_state": "AWAITING_PASSWORD",
            "classification": asdict(classification),
            "error": {"code": pdf_password_error.code, "message": str(pdf_password_error)},
            "records": [],
        }

    records = []
    pipeline_state = "CLASSIFIED"

    if classification.route_tier == "tier0_structured":
        if mime == "application/json":
            records = extract_ais_json(
                data,
                doc_id=doc_id,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                doc_type=classification.doc_type,
            )
            pipeline_state = "EXTRACTED"
        elif mime == "text/csv":
            records = extract_csv_records(
                data,
                doc_id=doc_id,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                doc_type=classification.doc_type,
            )
            pipeline_state = "EXTRACTED"
        elif mime in (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "application/vnd.ms-excel",
        ):
            records = extract_excel_records(
                data,
                doc_id=doc_id,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                doc_type=classification.doc_type,
            )
            pipeline_state = "EXTRACTED"
    elif classification.route_tier == "tier0_document":
        if mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            records, doc_text = extract_docx_records(
                data,
                doc_id=doc_id,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                doc_type=classification.doc_type,
            )
        else:
            records, doc_text = extract_txt_records(
                data,
                doc_id=doc_id,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                doc_type=classification.doc_type,
            )
        doc_classification = classify_document(
            mime=mime,
            data=data,
            filename=input_path.name,
            text_sample=doc_text,
            declared_doc_type=doc_type,
        )
        if doc_classification.is_aadhaar_card:
            logger.warning("Blocked Aadhaar upload in document doc_id=%s", doc_id)
            return {
                "pipeline_version": PIPELINE_VERSION,
                "doc_id": doc_id,
                "client_id": client_id,
                "firm_id": firm_id,
                "fy": fy,
                "ay": ay,
                "mime": mime,
                "doc_type": doc_classification.doc_type,
                "pipeline_state": "QUARANTINED",
                "classification": asdict(doc_classification),
                "error": {"code": "AADHAAR_UPLOAD_BLOCKED", "message": "Full Aadhaar card uploads are not permitted."},
                "records": [],
            }
        classification = doc_classification
        pipeline_state = "EXTRACTED"
    elif classification.route_tier == "tier1_digital_pdf":
        records = pdf_records
        pipeline_state = "EXTRACTED"
    elif classification.route_tier == "tier2_ocr":
        if os.environ.get("ORVEXA_OCR_ENABLED", "false").strip().lower() != "true":
            return {
                "pipeline_version": PIPELINE_VERSION,
                "doc_id": doc_id,
                "client_id": client_id,
                "firm_id": firm_id,
                "fy": fy,
                "ay": ay,
                "mime": mime,
                "doc_type": classification.doc_type,
                "pipeline_state": "FAILED",
                "classification": asdict(classification),
                "error": {
                    "code": "OCR_DISABLED_ON_CURRENT_WORKER",
                    "message": "Scanned documents require an OCR-enabled extraction worker. This worker is configured for lower-resource document types.",
                    "retryable": False,
                },
                "records": [],
            }
        records, ocr_text = extract_ocr(
            data,
            mime=mime,
            doc_id=doc_id,
            client_id=client_id,
            firm_id=firm_id,
            fy=fy,
            ay=ay,
            doc_type=classification.doc_type,
            password=pdf_password,
        )
        # Images and scanned PDFs have no trustworthy text layer before OCR.
        # Reclassify the OCR text before any result can reach a provider.
        ocr_classification = classify_document(
            mime=mime,
            data=data,
            filename=input_path.name,
            text_sample=ocr_text,
            declared_doc_type=doc_type,
        )
        if ocr_classification.is_aadhaar_card:
            logger.warning("Blocked Aadhaar upload after OCR doc_id=%s", doc_id)
            return {
                "pipeline_version": PIPELINE_VERSION,
                "doc_id": doc_id,
                "client_id": client_id,
                "firm_id": firm_id,
                "fy": fy,
                "ay": ay,
                "mime": mime,
                "doc_type": ocr_classification.doc_type,
                "pipeline_state": "QUARANTINED",
                "classification": asdict(ocr_classification),
                "error": {"code": "AADHAAR_UPLOAD_BLOCKED", "message": "Full Aadhaar card uploads are not permitted."},
                "records": [],
            }
        classification = ocr_classification
        pipeline_state = "EXTRACTED"

    return {
        "pipeline_version": PIPELINE_VERSION,
        "doc_id": doc_id,
        "client_id": client_id,
        "firm_id": firm_id,
        "fy": fy,
        "ay": ay,
        "mime": mime,
        "doc_type": classification.doc_type,
        "pipeline_state": pipeline_state,
        "classification": asdict(classification),
        "records": [rec.to_dict() for rec in records],
    }


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ORVEXA isolated file extraction worker")
    parser.add_argument("--input", required=True, type=Path, help="Path to local input file")
    parser.add_argument("--doc-id", required=True)
    parser.add_argument("--client-id", required=True)
    parser.add_argument("--firm-id", required=True)
    parser.add_argument("--fy", required=True)
    parser.add_argument("--ay", required=True)
    parser.add_argument("--doc-type", default="general")
    args = parser.parse_args(argv)
    pdf_password = os.environ.pop("ORVEXA_PDF_PASSWORD", None)

    try:
        result = run_extraction(
            args.input,
            doc_id=args.doc_id,
            client_id=args.client_id,
            firm_id=args.firm_id,
            fy=args.fy,
            ay=args.ay,
            doc_type=args.doc_type,
            pdf_password=pdf_password,
        )
    except Exception as exc:  # noqa: BLE001 - the worker must always return machine-readable output
        logger.exception("Extraction failed doc_id=%s", args.doc_id)
        result = _worker_error(
            exc,
            doc_id=args.doc_id,
            client_id=args.client_id,
            firm_id=args.firm_id,
            fy=args.fy,
            ay=args.ay,
        )
    json.dump(result, sys.stdout, default=_json_default)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
