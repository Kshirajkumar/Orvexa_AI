"""Unit tests for Tier 2 OCR path (quality gate, retry, normalized bbox, confidence)."""

import unittest

from extraction_worker.extractors.ocr import OcrWord, extract_ocr


class OcrTests(unittest.TestCase):
    def test_low_resolution_image_marked_missing_never_zero_filled(self) -> None:
        records, _ = extract_ocr(
            b"fake-tiny-image",
            mime="image/jpeg",
            doc_id="doc_tiny",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            doc_type="salary_slip",
            preprocessor=lambda _b, _v: (b"png", 200, 150, 0),
            ocr_runner=lambda _b, _p: [],
        )
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].status, "MISSING")
        self.assertIsNone(records[0].value)

    def test_extracts_fields_with_normalized_bbox_and_separate_ocr_confidence(self) -> None:
        words = [
            OcrWord("PAN:", 100, 100, 80, 30, 0.96),
            OcrWord("ABCPE1234F", 200, 100, 180, 30, 0.94),
            OcrWord("Net", 100, 300, 60, 30, 0.91),
            OcrWord("Pay:", 170, 300, 70, 30, 0.90),
            OcrWord("85,400", 500, 300, 120, 30, 0.58),  # low confidence
        ]
        records, _ = extract_ocr(
            b"fake-phone-photo",
            mime="image/jpeg",
            doc_id="doc_slip",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            doc_type="salary_slip",
            preprocessor=lambda _b, _v: (b"png", 1000, 1000, 90),
            ocr_runner=lambda _b, _p: words,
        )
        by_field = {r.field: r for r in records}
        self.assertEqual(by_field["pan"].value, "ABCPE1234F")
        self.assertEqual(by_field["pan"].ocr_confidence, 0.94)
        self.assertIsNone(by_field["pan"].map_confidence)
        self.assertEqual(by_field["pan"].source.page_rotation, 90)
        self.assertEqual(by_field["pan"].source.bbox, [0.2, 0.1, 0.38, 0.13])

        self.assertEqual(by_field["net_pay"].value, 85400.0)
        self.assertEqual(by_field["net_pay"].ocr_confidence, 0.58)
        self.assertTrue(any(v.rule == "ocr_confidence_threshold" for v in by_field["net_pay"].validation))

    def test_scanned_pdf_renders_via_pdf_renderer_and_retries_empty_image(self) -> None:
        calls = {"count": 0}

        def retry_runner(_b, _p):
            calls["count"] += 1
            if calls["count"] == 1:
                return []
            return [OcrWord("Gross", 10, 10, 50, 20, 0.9), OcrWord("Salary:", 70, 10, 60, 20, 0.9), OcrWord("9,00,000", 140, 10, 80, 20, 0.88)]

        records, _ = extract_ocr(
            b"fake-img",
            mime="image/png",
            doc_id="doc_retry",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            doc_type="salary_slip",
            preprocessor=lambda _b, _v: (b"png", 1000, 1000, 0),
            ocr_runner=retry_runner,
        )
        self.assertEqual(calls["count"], 2)
        self.assertEqual(records[0].value, 900000.0)

    def test_extracts_common_gst_invoice_fields_from_image_text(self) -> None:
        words = [
            OcrWord("Invoice", 10, 10, 70, 20, 0.95),
            OcrWord("No:", 85, 10, 35, 20, 0.95),
            OcrWord("INV-2026-001", 130, 10, 150, 20, 0.95),
            OcrWord("Taxable", 10, 50, 70, 20, 0.95),
            OcrWord("Value:", 85, 50, 55, 20, 0.95),
            OcrWord("1,000.00", 150, 50, 90, 20, 0.95),
            OcrWord("Grand", 10, 90, 55, 20, 0.95),
            OcrWord("Total:", 70, 90, 55, 20, 0.95),
            OcrWord("1,180.00", 140, 90, 90, 20, 0.95),
        ]
        records, _ = extract_ocr(
            b"fake-invoice",
            mime="image/png",
            doc_id="doc_invoice",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            doc_type="general",
            preprocessor=lambda _b, _v: (b"png", 1000, 1000, 0),
            ocr_runner=lambda _b, _p: words,
        )
        by_field = {r.field: r for r in records}
        self.assertEqual(by_field["invoice_number"].value, "INV-2026-001")
        self.assertEqual(by_field["taxable_value"].value, 1000.0)
        self.assertEqual(by_field["grand_total"].value, 1180.0)


if __name__ == "__main__":
    unittest.main()
