"""Tier 1 deterministic digital PDF extractor using pdfplumber with normalized bboxes."""

import io
import re
from typing import Any, Callable, Optional

from .. import PIPELINE_VERSION
from ..classifier import is_garbled_text
from ..models import CanonicalRecord, SourceDimensions, SourceLocation, ValidationEntry, normalize_bbox
from ..normalizer import normalize_indian_amount

ENGINE_VERSION = "pdfplumber@0.11.x"
MIN_DIGITAL_PAGE_CHARS = 10

FIELD_PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("pan", re.compile(r"\bPAN\s*(?:of\s+the\s+Employee|No\.?)?\s*[:\-]?\s*([A-Z]{5}[0-9]{4}[A-Z])\b", re.IGNORECASE), "str"),
    ("employer_tan", re.compile(r"\bTAN\s*(?:of\s+the\s+Deductor|No\.?)?\s*[:\-]?\s*([A-Z]{4}[0-9]{5}[A-Z])\b", re.IGNORECASE), "str"),
    ("gross_salary", re.compile(r"Gross\s+Salary\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("total_tds", re.compile(r"(?:Total\s+Tax\s+Deducted|Total\s+TDS)\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("opening_balance", re.compile(r"Opening\s+Balance\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?(?:[ \t]*(?:CR|DR))?)", re.IGNORECASE), "amount"),
    ("closing_balance", re.compile(r"Closing\s+Balance\s*[:\-]?\s*((?:\u20b9|Rs\.?|INR)?[ \t]*[\d,]+(?:\.\d{1,2})?(?:[ \t]*(?:CR|DR))?)", re.IGNORECASE), "amount"),
)


class PdfPasswordRequiredError(Exception):
    """Raised when a PDF is password-protected and no valid password was supplied."""

    def __init__(self, message: str = "PDF is password-protected.") -> None:
        super().__init__(message)
        self.code = "AWAITING_PASSWORD"


def _default_pdf_opener(data: bytes, password: Optional[str]) -> Any:
    try:
        import pdfplumber  # type: ignore
    except ImportError as exc:
        raise RuntimeError("pdfplumber is required for digital PDF extraction.") from exc
    return pdfplumber.open(io.BytesIO(data), password=password)


def extract_digital_pdf(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str,
    password: Optional[str] = None,
    pdf_opener: Optional[Callable[[bytes, Optional[str]], Any]] = None,
) -> tuple[list[CanonicalRecord], str]:
    """Extract text, tables, and normalized [0..1] bboxes from a digital PDF.

    Returns (records, full_text). Raises PdfPasswordRequiredError if encrypted
    and password is missing or incorrect.
    """
    opener = pdf_opener or _default_pdf_opener
    try:
        pdf_ctx = opener(data, password)
    except Exception as exc:
        msg = str(exc).lower()
        if "password" in msg or "encrypted" in msg or "incorrect" in msg:
            raise PdfPasswordRequiredError("PDF is password-protected; supply password to decrypt.") from exc
        raise

    records: list[CanonicalRecord] = []
    page_texts: list[str] = []
    ocr_needed_pages: set[int] = set()

    with pdf_ctx as pdf:
        for page_num, page in enumerate(pdf.pages, start=1):
            width = float(getattr(page, "width", 595.0) or 595.0)
            height = float(getattr(page, "height", 842.0) or 842.0)
            rotation = int(getattr(page, "rotation", 0) or 0) % 360
            if rotation not in (0, 90, 180, 270):
                rotation = 0

            text = page.extract_text() or ""
            non_ws_len = len("".join(text.split()))
            if non_ws_len < MIN_DIGITAL_PAGE_CHARS or is_garbled_text(text):
                ocr_needed_pages.add(page_num)
                page_texts.append("")
                continue

            page_texts.append(text)
            words = page.extract_words() if hasattr(page, "extract_words") else []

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
                    parsed_val = raw_val.upper()
                    currency = None

                bbox = _locate_snippet_bbox(words, raw_val, width, height)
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
                        source=SourceLocation(
                            page=page_num,
                            bbox=bbox,
                            text=snippet,
                            page_rotation=rotation,
                            source_dimensions=SourceDimensions(width=width, height=height, unit="pt"),
                        ),
                        method="pdf_text",
                        engine_version=ENGINE_VERSION,
                        pipeline_version=PIPELINE_VERSION,
                        validation=[ValidationEntry(rule="pdf_text_pattern", status="pass")],
                        status="NEEDS_REVIEW",
                    )
                )

    # Hybrid per-page fallback: route only garbled or scanned pages to PaddleOCR.
    # Only run OCR here if the digital text isn't already flagged as Aadhaar.
    if ocr_needed_pages and len(ocr_needed_pages) < len(page_texts):
        from ..classifier import classify_document
        pre_check = classify_document(mime="application/pdf", data=b"", filename="", text_sample="\n".join(t for t in page_texts if t))
        if not pre_check.is_aadhaar_card:
            try:
                from .paddle_ocr import extract_paddle_pages, render_pdf_pages
                rendered = render_pdf_pages(data, password, page_numbers=ocr_needed_pages)
                ocr_records, ocr_text = extract_paddle_pages(
                    rendered,
                    doc_id=doc_id,
                    client_id=client_id,
                    firm_id=firm_id,
                    fy=fy,
                    ay=ay,
                    doc_type=doc_type,
                )
                records.extend(ocr_records)
                if ocr_text.strip():
                    page_texts.append(ocr_text)
            except Exception:
                pass

    return records, "\n".join(t for t in page_texts if t)


def _locate_snippet_bbox(
    words: list[dict[str, Any]],
    target: str,
    width: float,
    height: float,
) -> Optional[list[float]]:
    if not words or not target:
        return None
    needle = target.replace(",", "").lower()
    for word in words:
        w_text = str(word.get("text", "")).replace(",", "").lower()
        if needle in w_text or (w_text and w_text in needle and len(w_text) >= 4):
            return normalize_bbox(
                float(word["x0"]),
                float(word["top"]),
                float(word["x1"]),
                float(word["bottom"]),
                width,
                height,
            )
    return None
