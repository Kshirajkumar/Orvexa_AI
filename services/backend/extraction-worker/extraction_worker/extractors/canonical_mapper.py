"""Canonical field & table mapper for PaddleOCR, digital PDF, and DOCX/TXT text."""

from __future__ import annotations

import re
from typing import Any, Optional

from .. import PIPELINE_VERSION
from ..models import CanonicalRecord, SourceDimensions, SourceLocation, ValidationEntry, normalize_bbox
from ..normalizer import normalize_indian_amount

# Bounded Indian tax & financial field patterns.
FIELD_PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("pan", re.compile(r"\bPAN\s*(?:of\s+the\s+(?:Employee|Taxpayer)|No\.?)?\s*[:\-]?\s*([A-Z]{5}[0-9]{4}[A-Z])\b", re.IGNORECASE), "str"),
    ("employer_tan", re.compile(r"\bTAN\s*(?:of\s+the\s+Deductor|No\.?)?\s*[:\-]?\s*([A-Z]{4}[0-9]{5}[A-Z])\b", re.IGNORECASE), "str"),
    ("invoice_number", re.compile(r"(?:Invoice|Inv\.?)\s*(?:No\.?|Number|#)\s*[:\-]?\s*([A-Z0-9][A-Z0-9/\-]{2,})", re.IGNORECASE), "str"),
    ("invoice_date", re.compile(r"(?:Invoice|Inv\.?)\s*Date\s*[:\-]?\s*(\d{1,2}[\-/]\d{1,2}[\-/]\d{2,4}|\d{4}[\-/]\d{1,2}[\-/]\d{1,2})", re.IGNORECASE), "str"),
    ("vendor_name", re.compile(r"(?:Supplier|Vendor|Seller)\s*Name\s*[:\-]?\s*([^\n]{2,80})", re.IGNORECASE), "str"),
    ("vendor_gstin", re.compile(r"(?:Supplier|Vendor|Seller)?\s*GSTIN\s*[:\-]?\s*([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][A-Z0-9]Z[A-Z0-9])", re.IGNORECASE), "str"),
    ("taxable_value", re.compile(r"Taxable\s*(?:Value|Amount)\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("total_gst", re.compile(r"(?:Total\s+)?GST\s*(?:Amount|Tax)?\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("grand_total", re.compile(r"(?:Grand\s+Total|Total\s+Invoice\s+Value|Total\s+Amount)\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("gross_salary", re.compile(r"Gross\s+Salary\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("total_tds", re.compile(r"(?:Total\s+Tax\s+Deducted|Total\s+TDS|Tax\s+Deducted)\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("net_pay", re.compile(r"Net\s+Pay\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("rent_paid", re.compile(r"(?:Rent\s+Paid|Received\s+Sum\s+of)\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("opening_balance", re.compile(r"Opening\s+Balance\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?(?:[ \t]*(?:CR|DR))?)", re.IGNORECASE), "amount"),
    ("closing_balance", re.compile(r"Closing\s+Balance\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?(?:[ \t]*(?:CR|DR))?)", re.IGNORECASE), "amount"),
)


def _locate_line_bbox(
    lines: list[dict[str, Any]],
    target: str,
    width: float,
    height: float,
) -> tuple[Optional[list[float]], Optional[float]]:
    if not lines or not target:
        return None, None
    needle = target.replace(",", "").lower()
    for line in lines:
        l_text = str(line.get("text", "")).replace(",", "").lower()
        if needle in l_text or (l_text and l_text in needle and len(l_text) >= 4):
            raw_box = line.get("bbox")
            conf = line.get("confidence")
            if isinstance(raw_box, (list, tuple)) and len(raw_box) >= 4 and width > 0 and height > 0:
                norm_box = normalize_bbox(
                    float(raw_box[0]),
                    float(raw_box[1]),
                    float(raw_box[2]),
                    float(raw_box[3]),
                    width,
                    height,
                )
                return norm_box, float(conf) if conf is not None else None
            return None, float(conf) if conf is not None else None
    return None, None


def map_text_to_canonical_records(
    *,
    text: str,
    lines: list[dict[str, Any]],
    page: Optional[int],
    width: Optional[float],
    height: Optional[float],
    unit: str,
    page_rotation: int,
    doc_id: str,
    doc_type: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    method: str,
    engine_version: str,
) -> list[CanonicalRecord]:
    """Map page text + OCR/PDF line boxes into CanonicalRecord objects."""
    records: list[CanonicalRecord] = []
    if not text or not text.strip():
        return records

    dims = (
        SourceDimensions(width=float(width), height=float(height), unit="px" if unit == "px" else "pt")
        if width and height and width > 0 and height > 0
        else None
    )

    for field_name, pattern, kind in FIELD_PATTERNS:
        match = pattern.search(text)
        if not match:
            continue
        raw_val = match.group(1).strip()
        snippet = match.group(0).strip()
        if kind == "amount":
            norm = normalize_indian_amount(raw_val)
            if not norm.is_valid:
                continue
            parsed_val: Any = norm.value
            currency: Optional[str] = "INR"
        else:
            parsed_val = raw_val.upper() if field_name in ("pan", "employer_tan", "vendor_gstin", "invoice_number") else raw_val
            currency = None

        bbox, conf = _locate_line_bbox(lines, raw_val, float(width or 0), float(height or 0))
        records.append(
            CanonicalRecord(
                doc_id=doc_id,
                doc_type=doc_type,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                field=field_name,
                value=parsed_val,
                raw_value=raw_val,
                currency=currency,
                ocr_confidence=conf,
                source=SourceLocation(
                    page=page,
                    bbox=bbox,
                    text=snippet,
                    page_rotation=page_rotation,
                    source_dimensions=dims,
                ),
                method=method,
                engine_version=engine_version,
                pipeline_version=PIPELINE_VERSION,
                validation=[ValidationEntry(rule=f"{method}_pattern", status="pass")],
                status="NEEDS_REVIEW",
            )
        )
    return records
