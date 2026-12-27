import io
import sys
from types import SimpleNamespace
import zipfile
from PIL import Image
import pytest

from extraction_worker.extractors.docx_txt import extract_docx_records, extract_txt_records
from extraction_worker.extractors.paddle_ocr import (
    extract_paddle_pages,
    parse_paddle_ocr_output,
    render_pdf_pages,
)


def _png_bytes(width: int, height: int) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color=(255, 255, 255)).save(buf, format="PNG")
    return buf.getvalue()


def test_render_pdf_pages_is_lazy_and_releases_each_page(monkeypatch):
    events = []

    class FakeBitmap:
        def to_pil(self):
            return Image.new('RGB', (800, 900), color='white')

        def close(self):
            events.append('bitmap_closed')

    class FakePage:
        def __init__(self, number):
            self.number = number

        def render(self, scale):
            events.append(f'render_{self.number}_{scale}')
            return FakeBitmap()

        def close(self):
            events.append(f'page_{self.number}_closed')

    class FakePdf:
        def __init__(self, *_args, **_kwargs):
            events.append('pdf_opened')

        def __iter__(self):
            return iter([FakePage(1), FakePage(2)])

        def close(self):
            events.append('pdf_closed')

    monkeypatch.setitem(sys.modules, 'pypdfium2', SimpleNamespace(PdfDocument=FakePdf))
    pages = render_pdf_pages(b'%PDF-fake')
    assert events == []

    first = next(pages)
    assert first[0] == 1 and first[2:] == (800, 900)
    assert 'render_2_2.5' not in events
    assert 'page_1_closed' in events and 'bitmap_closed' in events

    second = next(pages)
    assert second[0] == 2
    with pytest.raises(StopIteration):
        next(pages)
    assert events[-1] == 'pdf_closed'


def test_parse_paddle_ocr_output_normalizes_polygon_boxes():
    lines, text, mean_conf = parse_paddle_ocr_output([{
        "rec_texts": ["Invoice No: INV-42", "   "],
        "rec_scores": [0.96, 0.5],
        "rec_boxes": [[[10, 20], [110, 20], [110, 40], [10, 40]]],
    }])
    assert len(lines) == 1
    assert lines[0]["bbox"] == [10.0, 20.0, 110.0, 40.0]
    assert lines[0]["confidence"] == 0.96
    assert "INV-42" in text
    assert mean_conf == 0.96


def test_extract_paddle_pages_maps_canonical_fields_without_vl_escalation():
    calls = []

    def fake_runner(_img_bytes: bytes, use_vl: bool):
        calls.append(use_vl)
        return (
            [{"text": "PAN: ABCDE1234F", "confidence": 0.94, "bbox": [50, 100, 350, 140]}],
            "PAN: ABCDE1234F\nGross Salary: ₹12,50,000.00",
            0.94,
        )

    records, _text = extract_paddle_pages(
        [(1, _png_bytes(1000, 1000), 1000, 1000)],
        doc_id="doc-1",
        client_id="cli-1",
        firm_id="firm-1",
        fy="2025-26",
        ay="2026-27",
        doc_type="form16_part_b",
        paddle_runner=fake_runner,
    )
    assert calls == [False]  # High confidence + fields found => no VL-1.8 escalation
    fields = {r.field: r for r in records}
    assert fields["pan"].value == "ABCDE1234F"
    assert fields["gross_salary"].value == 1250000.0
    assert fields["pan"].source.bbox == [0.05, 0.1, 0.35, 0.14]


def test_extract_paddle_pages_escalates_to_vl_on_low_confidence(monkeypatch):
    monkeypatch.setenv("ORVEXA_PADDLE_VL_FALLBACK", "true")
    calls = []

    def fake_runner(_img_bytes: bytes, use_vl: bool):
        calls.append(use_vl)
        if not use_vl:
            return ([{"text": "blurry", "confidence": 0.42, "bbox": [10, 10, 50, 30]}], "blurry", 0.42)
        return (
            [{"text": "PAN: ABCDE1234F", "confidence": 0.91, "bbox": [50, 100, 350, 140]}],
            "PAN: ABCDE1234F",
            0.91,
        )

    records, _text = extract_paddle_pages(
        [(1, _png_bytes(1000, 1000), 1000, 1000)],
        doc_id="doc-2",
        client_id="cli-1",
        firm_id="firm-1",
        fy="2025-26",
        ay="2026-27",
        doc_type="form16_part_b",
        paddle_runner=fake_runner,
    )
    assert calls == [False, True]
    assert any(r.field == "pan" and r.value == "ABCDE1234F" and r.method == "paddleocr_vl" for r in records)


def test_extract_paddle_pages_flags_low_resolution():
    records, _ = extract_paddle_pages(
        [(1, _png_bytes(200, 200), 200, 200)],
        doc_id="doc-3",
        client_id="cli-1",
        firm_id="firm-1",
        fy="2025-26",
        ay="2026-27",
        doc_type="general",
    )
    assert len(records) == 1
    assert records[0].field == "page_1_readability"
    assert records[0].value == "LOW_RESOLUTION"


def test_extract_txt_and_docx_records():
    txt_records, _ = extract_txt_records(
        b"Notice under section 143\nPAN: ABCDE1234F",
        doc_id="doc-4",
        client_id="cli-1",
        firm_id="firm-1",
        fy="2025-26",
        ay="2026-27",
        doc_type="notice",
    )
    assert any(r.field == "pan" and r.value == "ABCDE1234F" for r in txt_records)

    import docx
    doc = docx.Document()
    doc.add_paragraph("Invoice No: INV-99")
    buf = io.BytesIO()
    doc.save(buf)
    # Inject an embedded image into word/media/img1.png
    out_buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(buf.getvalue()), "r") as zin, zipfile.ZipFile(out_buf, "w") as zout:
        for item in zin.infolist():
            zout.writestr(item, zin.read(item.filename))
        zout.writestr("word/media/img1.png", _png_bytes(800, 800))

    docx_records, _ = extract_docx_records(
        out_buf.getvalue(),
        doc_id="doc-5",
        client_id="cli-1",
        firm_id="firm-1",
        fy="2025-26",
        ay="2026-27",
        doc_type="gst_invoice",
        paddle_runner=lambda _b, _vl: (
            [{"text": "Grand Total: ₹5,000.00", "confidence": 0.95, "bbox": [10, 10, 200, 40]}],
            "Grand Total: ₹5,000.00",
            0.95,
        ),
    )
    fields = {r.field: r.value for r in docx_records}
    assert fields["invoice_number"] == "INV-99"
    assert fields["grand_total"] == 5000.0
