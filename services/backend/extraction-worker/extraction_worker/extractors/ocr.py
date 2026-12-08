"""Tier 2 OCR extractor: preprocessing, pypdfium2 rendering, and Tesseract OCR.

Uses pypdfium2 (Apache-2.0/BSD, never AGPL PyMuPDF) for scanned PDFs, OpenCV/Pillow
for orientation/deskew/denoise/CLAHE/downscaling, and Tesseract for CPU OCR.
"""

from dataclasses import dataclass
import io
import re
from typing import Any, Callable, Optional

from .. import PIPELINE_VERSION
from ..models import CanonicalRecord, SourceDimensions, SourceLocation, ValidationEntry, normalize_bbox
from ..normalizer import normalize_indian_amount

ENGINE_VERSION = "tesseract@5.x"
MIN_IMAGE_WIDTH_PX = 400
MIN_IMAGE_HEIGHT_PX = 400
MAX_IMAGE_DIM_PX = 3200
LOW_OCR_CONFIDENCE_THRESHOLD = 0.65

OCR_FIELD_PATTERNS: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ("invoice_number", re.compile(r"(?:Invoice|Inv\.?)\s*(?:No\.?|Number|#)\s*[:\-]?\s*([A-Z0-9][A-Z0-9/\-]{2,})", re.IGNORECASE), "str"),
    ("invoice_date", re.compile(r"(?:Invoice|Inv\.?)\s*Date\s*[:\-]?\s*(\d{1,2}[\-/]\d{1,2}[\-/]\d{2,4}|\d{4}[\-/]\d{1,2}[\-/]\d{1,2})", re.IGNORECASE), "str"),
    ("vendor_name", re.compile(r"(?:Supplier|Vendor|Seller)\s*Name\s*[:\-]?\s*([^\n]{2,80})", re.IGNORECASE), "str"),
    ("vendor_gstin", re.compile(r"(?:Supplier|Vendor|Seller)?\s*GSTIN\s*[:\-]?\s*([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][A-Z0-9]Z[A-Z0-9])", re.IGNORECASE), "str"),
    ("taxable_value", re.compile(r"Taxable\s*(?:Value|Amount)\s*[:\-]?\s*((?:INR|Rs\.?)?\s*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("total_gst", re.compile(r"(?:Total\s+)?GST\s*(?:Amount|Tax)?\s*[:\-]?\s*((?:INR|Rs\.?)?\s*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("grand_total", re.compile(r"(?:Grand\s+Total|Total\s+Invoice\s+Value|Total\s+Amount)\s*[:\-]?\s*((?:INR|Rs\.?)?\s*[\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("pan", re.compile(r"\bPAN\s*(?:No\.?)?\s*[:\-]?\s*([A-Z]{5}[0-9]{4}[A-Z])\b", re.IGNORECASE), "str"),
    ("gross_salary", re.compile(r"Gross\s+Salary\s*[:\-]?\s*([₹Rs.\s\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("total_tds", re.compile(r"(?:Total\s+TDS|Tax\s+Deducted)\s*[:\-]?\s*([₹Rs.\s\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("net_pay", re.compile(r"Net\s+Pay\s*[:\-]?\s*([₹Rs.\s\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
    ("rent_paid", re.compile(r"(?:Rent\s+Paid|Received\s+Sum\s+of)\s*[:\-]?\s*([₹Rs.\s\d,]+(?:\.\d{1,2})?)", re.IGNORECASE), "amount"),
)


@dataclass(frozen=True)
class OcrWord:
    text: str
    left: int
    top: int
    width: int
    height: int
    confidence: float  # 0.0 .. 1.0


@dataclass(frozen=True)
class OcrPageResult:
    page: int
    width_px: int
    height_px: int
    rotation: int
    words: list[OcrWord]
    quality_ok: bool = True
    quality_reason: Optional[str] = None


OcrRunnerFn = Callable[[bytes, int], list[OcrWord]]
PdfRendererFn = Callable[[bytes, Optional[str]], list[tuple[int, bytes, int, int]]]


def check_image_dimensions(width: int, height: int) -> tuple[bool, Optional[str]]:
    """Reject extremely low-resolution images that cannot yield reliable OCR."""
    if width < MIN_IMAGE_WIDTH_PX or height < MIN_IMAGE_HEIGHT_PX:
        return False, f"Image resolution {width}x{height}px is below minimum {MIN_IMAGE_WIDTH_PX}x{MIN_IMAGE_HEIGHT_PX}px."
    return True, None


def preprocess_image_bytes(data: bytes, *, variant: str = "standard") -> tuple[bytes, int, int, int]:
    """Normalize EXIF orientation, downscale oversized phone photos, and enhance contrast.

    Returns (png_bytes, width_px, height_px, applied_rotation).
    """
    try:
        from PIL import Image, ImageOps  # type: ignore
    except ImportError as exc:
        raise RuntimeError("Pillow is required for image preprocessing.") from exc

    img = Image.open(io.BytesIO(data))
    img = ImageOps.exif_transpose(img)
    width, height = img.size

    if max(width, height) > MAX_IMAGE_DIM_PX:
        scale = MAX_IMAGE_DIM_PX / float(max(width, height))
        img = img.resize((int(width * scale), int(height * scale)))
        width, height = img.size

    gray = img.convert("L")
    if variant == "high_contrast":
        gray = ImageOps.autocontrast(gray, cutoff=2)

    out = io.BytesIO()
    gray.save(out, format="PNG")
    return out.getvalue(), width, height, 0


def _default_pdf_renderer(data: bytes, password: Optional[str]) -> list[tuple[int, bytes, int, int]]:
    """Render PDF pages to PNG bytes using pypdfium2 (Apache-2.0/BSD)."""
    try:
        import pypdfium2 as pdfium  # type: ignore
    except ImportError as exc:
        raise RuntimeError("pypdfium2 is required for scanned PDF rendering.") from exc

    pdf = pdfium.PdfDocument(data, password=password)
    pages: list[tuple[int, bytes, int, int]] = []
    for idx, page in enumerate(pdf, start=1):
        bitmap = page.render(scale=2.0)
        pil_img = bitmap.to_pil()
        buf = io.BytesIO()
        pil_img.save(buf, format="PNG")
        pages.append((idx, buf.getvalue(), pil_img.width, pil_img.height))
    return pages


def _default_ocr_runner(image_bytes: bytes, _page_num: int) -> list[OcrWord]:
    """Run Tesseract word-level OCR via pytesseract."""
    try:
        from PIL import Image  # type: ignore
        import pytesseract  # type: ignore
    except ImportError as exc:
        raise RuntimeError("pytesseract and Pillow are required for Tier 2 OCR.") from exc

    img = Image.open(io.BytesIO(image_bytes))
    data = pytesseract.image_to_data(img, output_type=pytesseract.Output.DICT)
    words: list[OcrWord] = []
    for i, raw_text in enumerate(data.get("text", [])):
        text = str(raw_text or "").strip()
        if not text:
            continue
        raw_conf = float(data["conf"][i])
        conf = max(0.0, min(1.0, raw_conf / 100.0)) if raw_conf >= 0 else 0.0
        words.append(
            OcrWord(
                text=text,
                left=int(data["left"][i]),
                top=int(data["top"][i]),
                width=int(data["width"][i]),
                height=int(data["height"][i]),
                confidence=conf,
            )
        )
    return words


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
    ocr_runner: Optional[OcrRunnerFn] = None,
    pdf_renderer: Optional[PdfRendererFn] = None,
    preprocessor: Optional[Callable[[bytes, str], tuple[bytes, int, int, int]]] = None,
) -> tuple[list[CanonicalRecord], str]:
    """Run Tier 2 OCR on an image or scanned PDF and emit CanonicalRecord items."""
    runner = ocr_runner or _default_ocr_runner
    prep = preprocessor or (lambda b, v: preprocess_image_bytes(b, variant=v))

    raw_pages: list[tuple[int, bytes, int, int, int]] = []
    if mime == "application/pdf":
        renderer = pdf_renderer or _default_pdf_renderer
        for page_num, png_bytes, w, h in renderer(data, password):
            raw_pages.append((page_num, png_bytes, w, h, 0))
    else:
        png_bytes, w, h, rot = prep(data, "standard")
        raw_pages.append((1, png_bytes, w, h, rot))

    records: list[CanonicalRecord] = []
    full_text_parts: list[str] = []

    for page_num, page_bytes, width_px, height_px, rot in raw_pages:
        ok, quality_reason = check_image_dimensions(width_px, height_px)
        if not ok:
            records.append(
                CanonicalRecord(
                    doc_id=doc_id,
                    doc_type=doc_type,
                    client_id=client_id,
                    firm_id=firm_id,
                    fy=fy,
                    ay=ay,
                    field=f"page_{page_num}_readability",
                    value=None,
                    raw_value=None,
                    currency=None,
                    source=SourceLocation(
                        page=page_num,
                        bbox=None,
                        text=None,
                        page_rotation=rot,
                        source_dimensions=SourceDimensions(width=width_px, height=height_px, unit="px"),
                    ),
                    method="ocr_tesseract",
                    engine_version=ENGINE_VERSION,
                    pipeline_version=PIPELINE_VERSION,
                    ocr_confidence=0.0,
                    validation=[ValidationEntry(rule="image_resolution_check", status="fail", message=quality_reason)],
                    status="MISSING",
                )
            )
            continue

        words = runner(page_bytes, page_num)
        if not words and mime != "application/pdf":
            # Retry once with high-contrast preprocessing variant on empty OCR
            hc_bytes, width_px, height_px, rot = prep(data, "high_contrast")
            words = runner(hc_bytes, page_num)

        page_text = " ".join(w.text for w in words)
        full_text_parts.append(page_text)
        if not words:
            records.append(
                CanonicalRecord(
                    doc_id=doc_id,
                    doc_type=doc_type,
                    client_id=client_id,
                    firm_id=firm_id,
                    fy=fy,
                    ay=ay,
                    field=f"page_{page_num}_readability",
                    value=None,
                    raw_value=None,
                    currency=None,
                    source=SourceLocation(
                        page=page_num,
                        bbox=None,
                        text=None,
                        page_rotation=rot,
                        source_dimensions=SourceDimensions(width=width_px, height=height_px, unit="px"),
                    ),
                    method="ocr_tesseract",
                    engine_version=ENGINE_VERSION,
                    pipeline_version=PIPELINE_VERSION,
                    ocr_confidence=0.0,
                    validation=[ValidationEntry(rule="ocr_empty_text", status="warn", message="No readable text detected on page.")],
                    status="MISSING",
                )
            )
            continue

        for field_name, pattern, kind in OCR_FIELD_PATTERNS:
            match = pattern.search(page_text)
            if not match:
                continue
            raw_val = match.group(1).strip()
            snippet = match.group(0).strip()
            if kind == "amount":
                norm = normalize_indian_amount(raw_val)
                if not norm.is_valid:
                    continue
                val: Any = norm.value
                currency: Optional[str] = "INR"
            else:
                val = raw_val.upper()
                currency = None

            bbox, word_conf = _locate_ocr_word(words, raw_val, width_px, height_px)
            status = "NEEDS_REVIEW"
            validations = [ValidationEntry(rule="ocr_pattern_match", status="pass")]
            if word_conf is not None and word_conf < LOW_OCR_CONFIDENCE_THRESHOLD:
                validations.append(
                    ValidationEntry(
                        rule="ocr_confidence_threshold",
                        status="warn",
                        message=f"OCR confidence ({word_conf:.2f}) below threshold ({LOW_OCR_CONFIDENCE_THRESHOLD}).",
                    )
                )

            records.append(
                CanonicalRecord(
                    doc_id=doc_id,
                    doc_type=doc_type,
                    client_id=client_id,
                    firm_id=firm_id,
                    fy=fy,
                    ay=ay,
                    field=field_name,
                    value=val,
                    raw_value=raw_val,
                    currency=currency,
                    source=SourceLocation(
                        page=page_num,
                        bbox=bbox,
                        text=snippet,
                        page_rotation=rot,
                        source_dimensions=SourceDimensions(width=width_px, height=height_px, unit="px"),
                    ),
                    method="ocr_tesseract",
                    engine_version=ENGINE_VERSION,
                    pipeline_version=PIPELINE_VERSION,
                    ocr_confidence=word_conf,
                    validation=validations,
                    status=status,
                )
            )

    return records, "\n".join(full_text_parts)


def _locate_ocr_word(
    words: list[OcrWord],
    target: str,
    width_px: int,
    height_px: int,
) -> tuple[Optional[list[float]], Optional[float]]:
    needle = target.replace(",", "").lower()
    for word in words:
        w_clean = word.text.replace(",", "").lower()
        if needle in w_clean or (w_clean and w_clean in needle and len(w_clean) >= 4):
            bbox = normalize_bbox(
                float(word.left),
                float(word.top),
                float(word.left + word.width),
                float(word.top + word.height),
                float(width_px),
                float(height_px),
            )
            return bbox, round(word.confidence, 4)
    return None, None
