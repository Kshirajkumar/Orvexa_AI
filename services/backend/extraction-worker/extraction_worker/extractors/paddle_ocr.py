"""Tier 2 PaddleOCR extractor: PP-OCRv6 + PPStructureV3 + selective PaddleOCR-VL-1.8.

Replaces legacy Tesseract OCR completely. Uses pypdfium2 for scanned PDF rendering,
Pillow for EXIF normalization & resolution bounds, and a lazy singleton PaddleEnginePool
so the persistent worker daemon loads models once in memory.
"""

from __future__ import annotations

import io
import os
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Optional

from .. import PIPELINE_VERSION
from ..models import CanonicalRecord, SourceDimensions, SourceLocation, ValidationEntry
from .canonical_mapper import map_text_to_canonical_records

ENGINE_VERSION = "paddleocr@3.8.0"
MIN_IMAGE_WIDTH_PX = 400
MIN_IMAGE_HEIGHT_PX = 400
MAX_IMAGE_DIM_PX = 3200
LOW_OCR_CONFIDENCE_THRESHOLD = 0.75


def check_image_dimensions(width: int, height: int) -> tuple[bool, Optional[str]]:
    if width < MIN_IMAGE_WIDTH_PX or height < MIN_IMAGE_HEIGHT_PX:
        return False, f"Image resolution {width}x{height}px is below minimum {MIN_IMAGE_WIDTH_PX}x{MIN_IMAGE_HEIGHT_PX}px."
    return True, None


def preprocess_image_bytes(data: bytes) -> tuple[bytes, int, int, int]:
    """Normalize EXIF orientation and cap oversized mobile photos."""
    try:
        from PIL import Image, ImageOps  # type: ignore
    except ImportError as exc:
        raise RuntimeError("Pillow is required for image preprocessing.") from exc

    img = Image.open(io.BytesIO(data))
    img = ImageOps.exif_transpose(img)
    if img.mode not in ("RGB", "L"):
        img = img.convert("RGB")
    width, height = img.size

    if max(width, height) > MAX_IMAGE_DIM_PX:
        scale = MAX_IMAGE_DIM_PX / float(max(width, height))
        img = img.resize((int(width * scale), int(height * scale)))
        width, height = img.size

    out = io.BytesIO()
    img.save(out, format="PNG")
    return out.getvalue(), width, height, 0


def render_pdf_pages(
    data: bytes,
    password: Optional[str] = None,
    page_numbers: Optional[set[int]] = None,
) -> Iterator[tuple[int, bytes, int, int]]:
    """Lazily render selected PDF pages so image buffers are bounded to one page."""
    try:
        import pypdfium2 as pdfium  # type: ignore
    except ImportError as exc:
        raise RuntimeError("pypdfium2 is required for scanned PDF rendering.") from exc

    pdf = pdfium.PdfDocument(data, password=password)
    try:
        for idx, page in enumerate(pdf, start=1):
            if page_numbers is not None and idx not in page_numbers:
                page.close()
                continue
            bitmap = page.render(scale=2.5)
            pil_img = bitmap.to_pil()
            try:
                buf = io.BytesIO()
                pil_img.save(buf, format="PNG")
                rendered = (idx, buf.getvalue(), pil_img.width, pil_img.height)
            finally:
                pil_img.close()
                bitmap.close()
                page.close()
            yield rendered
    finally:
        pdf.close()


class PaddleEnginePool:
    """Thread-safe lazy singleton for PaddleOCR, PPStructureV3, and selective PaddleOCRVL."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ocr: Any = None
        self._vl: Any = None

    def get_ocr(self) -> Any:
        with self._lock:
            if self._ocr is None:
                from paddleocr import PaddleOCR  # type: ignore
                self._ocr = PaddleOCR(
                    lang="en",
                    use_doc_orientation_classify=True,
                    use_doc_unwarping=True,
                    use_textline_orientation=True,
                )
            return self._ocr

    def get_vl(self) -> Any:
        with self._lock:
            if self._vl is None:
                from paddleocr import PaddleOCRVL  # type: ignore
                self._vl = PaddleOCRVL(pipeline_version="v1.8")
            return self._vl


_ENGINE_POOL = PaddleEnginePool()


def _extract_attr_or_key(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    val = getattr(obj, key, default)
    return val() if callable(val) else val


def _to_list(value: Any) -> list[Any]:
    if value is None:
        return []
    if hasattr(value, "tolist"):
        value = value.tolist()
    return list(value) if isinstance(value, (list, tuple)) else []


def parse_paddle_ocr_output(raw_results: Any) -> tuple[list[dict[str, Any]], str, float]:
    """Convert PaddleOCR predict() output into normalized line dicts, full text, and mean confidence."""
    lines: list[dict[str, Any]] = []
    texts_out: list[str] = []
    confidences: list[float] = []

    for res in raw_results or []:
        payload = res
        if hasattr(res, "json"):
            payload = _extract_attr_or_key(res, "json", res)
        if isinstance(payload, str):
            import json
            payload = json.loads(payload)

        rec_texts = _to_list(_extract_attr_or_key(payload, "rec_texts"))
        rec_scores = _to_list(_extract_attr_or_key(payload, "rec_scores"))
        rec_boxes = _to_list(_extract_attr_or_key(payload, "rec_boxes"))

        for idx, raw_text in enumerate(rec_texts):
            text = str(raw_text or "").strip()
            if not text:
                continue
            conf = float(rec_scores[idx]) if idx < len(rec_scores) and rec_scores[idx] is not None else 0.0
            box = rec_boxes[idx] if idx < len(rec_boxes) else None
            if hasattr(box, "tolist"):
                box = box.tolist()
            # Normalize polygon [[x,y], ...] -> [x0, y0, x1, y1]
            flat_box: Optional[list[float]] = None
            if isinstance(box, (list, tuple)) and len(box) >= 4:
                if isinstance(box[0], (list, tuple)):
                    xs = [float(pt[0]) for pt in box]
                    ys = [float(pt[1]) for pt in box]
                    flat_box = [min(xs), min(ys), max(xs), max(ys)]
                else:
                    flat_box = [float(box[0]), float(box[1]), float(box[2]), float(box[3])]
            lines.append({"text": text, "confidence": conf, "bbox": flat_box})
            texts_out.append(text)
            confidences.append(conf)

    mean_conf = (sum(confidences) / len(confidences)) if confidences else 0.0
    return lines, "\n".join(texts_out), round(mean_conf, 4)


def _default_paddle_runner(image_bytes: bytes, *, use_vl: bool = False) -> tuple[list[dict[str, Any]], str, float]:
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
        tmp.write(image_bytes)
        tmp_path = Path(tmp.name)
    try:
        engine = _ENGINE_POOL.get_vl() if use_vl else _ENGINE_POOL.get_ocr()
        raw_results = list(engine.predict(str(tmp_path)))
        return parse_paddle_ocr_output(raw_results)
    finally:
        tmp_path.unlink(missing_ok=True)


PaddleRunnerFn = Callable[[bytes, bool], tuple[list[dict[str, Any]], str, float]]


def extract_paddle_pages(
    pages: Iterable[tuple[int, bytes, int, int]],
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str,
    paddle_runner: Optional[PaddleRunnerFn] = None,
) -> tuple[list[CanonicalRecord], str]:
    """Run PP-OCRv6 (with selective PaddleOCR-VL-1.8 escalation) on rendered PNG pages."""
    runner = paddle_runner or (lambda b, vl: _default_paddle_runner(b, use_vl=vl))
    vl_enabled = os.environ.get("ORVEXA_PADDLE_VL_FALLBACK", "true").lower() == "true"

    all_records: list[CanonicalRecord] = []
    all_texts: list[str] = []

    try:
          for page_num, png_bytes, width, height in pages:
            ok_dim, dim_reason = check_image_dimensions(width, height)
            if not ok_dim:
                all_records.append(
                    CanonicalRecord(
                        doc_id=doc_id,
                        doc_type=doc_type,
                        client_id=client_id,
                        firm_id=firm_id,
                        fy=fy,
                        ay=ay,
                        field=f"page_{page_num}_readability",
                        value="LOW_RESOLUTION",
                        raw_value=f"{width}x{height}",
                        currency=None,
                        source=SourceLocation(
                            page=page_num,
                            bbox=None,
                            text=dim_reason,
                            source_dimensions=SourceDimensions(width=float(width), height=float(height), unit="px"),
                        ),
                        method="paddleocr",
                        engine_version=ENGINE_VERSION,
                        pipeline_version=PIPELINE_VERSION,
                        validation=[ValidationEntry(rule="image_resolution", status="fail", message=dim_reason)],
                        status="NEEDS_REVIEW",
                    )
                )
                continue

            lines, page_text, mean_conf = runner(png_bytes, False)
            page_records = map_text_to_canonical_records(
                text=page_text,
                lines=lines,
                page=page_num,
                width=float(width),
                height=float(height),
                unit="px",
                page_rotation=0,
                doc_id=doc_id,
                doc_type=doc_type,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                method="paddleocr",
                engine_version=ENGINE_VERSION,
            )

            # Selective escalation to PaddleOCR-VL-1.8 only on low-confidence or unmapped pages
            if vl_enabled and (mean_conf < LOW_OCR_CONFIDENCE_THRESHOLD or not page_records):
                vl_lines, vl_text, vl_conf = runner(png_bytes, True)
                if vl_text.strip() and (vl_conf > mean_conf or len(vl_text) > len(page_text)):
                    vl_records = map_text_to_canonical_records(
                        text=vl_text,
                        lines=vl_lines,
                        page=page_num,
                        width=float(width),
                        height=float(height),
                        unit="px",
                        page_rotation=0,
                        doc_id=doc_id,
                        doc_type=doc_type,
                        client_id=client_id,
                        firm_id=firm_id,
                        fy=fy,
                        ay=ay,
                        method="paddleocr_vl",
                        engine_version="paddleocr-vl@1.8",
                    )
                    if len(vl_records) >= len(page_records):
                        page_records = vl_records
                        page_text = vl_text
                        mean_conf = vl_conf

            all_texts.append(page_text)
            all_records.extend(page_records)

            if mean_conf < LOW_OCR_CONFIDENCE_THRESHOLD and page_text.strip():
                all_records.append(
                    CanonicalRecord(
                        doc_id=doc_id,
                        doc_type=doc_type,
                        client_id=client_id,
                        firm_id=firm_id,
                        fy=fy,
                        ay=ay,
                        field=f"page_{page_num}_readability",
                        value="LOW_CONFIDENCE",
                        raw_value=str(mean_conf),
                        currency=None,
                        ocr_confidence=mean_conf,
                        source=SourceLocation(
                            page=page_num,
                            bbox=None,
                            text=f"Mean PaddleOCR confidence {mean_conf:.2f} below {LOW_OCR_CONFIDENCE_THRESHOLD:.2f}",
                            source_dimensions=SourceDimensions(width=float(width), height=float(height), unit="px"),
                        ),
                        method="paddleocr",
                        engine_version=ENGINE_VERSION,
                        pipeline_version=PIPELINE_VERSION,
                        validation=[ValidationEntry(rule="ocr_confidence", status="warn", message=f"Low OCR confidence ({mean_conf:.2f})")],
                        status="NEEDS_REVIEW",
                    )
                )
    finally:
        close_pages = getattr(pages, "close", None)
        if callable(close_pages):
            close_pages()
    return all_records, "\n".join(all_texts)


def extract_ocr(
    data: bytes,
    *,
    mime: str,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str,
    password: Optional[str] = None,
    paddle_runner: Optional[PaddleRunnerFn] = None,
    pdf_renderer: Optional[Callable[[bytes, Optional[str]], Iterable[tuple[int, bytes, int, int]]]] = None,
) -> tuple[list[CanonicalRecord], str]:
    """Run Tier 2 PaddleOCR on an image or scanned PDF."""
    if mime == "application/pdf":
        renderer = pdf_renderer or (lambda d, pw: render_pdf_pages(d, pw))
        pages = renderer(data, password)
    else:
        png_bytes, w, h, _rot = preprocess_image_bytes(data)
        pages = [(1, png_bytes, w, h)]
    return extract_paddle_pages(
        pages,
        doc_id=doc_id,
        client_id=client_id,
        firm_id=firm_id,
        fy=fy,
        ay=ay,
        doc_type=doc_type,
        paddle_runner=paddle_runner,
    )
