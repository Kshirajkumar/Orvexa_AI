"""Tier 0/2 extractor for DOCX and plain-text documents (with embedded image OCR)."""

from __future__ import annotations

import io
import zipfile
from typing import Optional

from ..models import CanonicalRecord
from .canonical_mapper import map_text_to_canonical_records
from .paddle_ocr import PaddleRunnerFn, extract_paddle_pages, preprocess_image_bytes

DOCX_ENGINE_VERSION = "python-docx@1.x"
TXT_ENGINE_VERSION = "python-txt@std"


def extract_txt_records(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str,
) -> tuple[list[CanonicalRecord], str]:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("latin-1")
    records = map_text_to_canonical_records(
        text=text,
        lines=[],
        page=1,
        width=None,
        height=None,
        unit="pt",
        page_rotation=0,
        doc_id=doc_id,
        doc_type=doc_type,
        client_id=client_id,
        firm_id=firm_id,
        fy=fy,
        ay=ay,
        method="txt_parse",
        engine_version=TXT_ENGINE_VERSION,
    )
    return records, text


def extract_docx_records(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str,
    paddle_runner: Optional[PaddleRunnerFn] = None,
) -> tuple[list[CanonicalRecord], str]:
    """Extract paragraphs, tables, and embedded media images (via PaddleOCR) from DOCX."""
    try:
        import docx  # type: ignore
    except ImportError as exc:
        raise RuntimeError("python-docx is required for DOCX extraction.") from exc

    document = docx.Document(io.BytesIO(data))
    parts: list[str] = [p.text.strip() for p in document.paragraphs if p.text and p.text.strip()]
    for table in document.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells if cell.text and cell.text.strip()]
            if cells:
                parts.append(" | ".join(cells))

    full_text = "\n".join(parts)
    records = map_text_to_canonical_records(
        text=full_text,
        lines=[],
        page=1,
        width=None,
        height=None,
        unit="pt",
        page_rotation=0,
        doc_id=doc_id,
        doc_type=doc_type,
        client_id=client_id,
        firm_id=firm_id,
        fy=fy,
        ay=ay,
        method="docx_parse",
        engine_version=DOCX_ENGINE_VERSION,
    )

    # Extract embedded images in word/media/* and route through PaddleOCR
    image_pages: list[tuple[int, bytes, int, int]] = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        media_names = [
            name for name in sorted(zf.namelist())
            if name.startswith("word/media/") and name.lower().endswith((".png", ".jpg", ".jpeg", ".webp"))
        ]
        for idx, name in enumerate(media_names, start=1):
            img_bytes = zf.read(name)
            try:
                png_bytes, w, h, _ = preprocess_image_bytes(img_bytes)
                image_pages.append((idx, png_bytes, w, h))
            except Exception:
                continue

    if image_pages:
        ocr_records, ocr_text = extract_paddle_pages(
            image_pages,
            doc_id=doc_id,
            client_id=client_id,
            firm_id=firm_id,
            fy=fy,
            ay=ay,
            doc_type=doc_type,
            paddle_runner=paddle_runner,
        )
        records.extend(ocr_records)
        if ocr_text.strip():
            full_text = f"{full_text}\n{ocr_text}".strip()

    return records, full_text
