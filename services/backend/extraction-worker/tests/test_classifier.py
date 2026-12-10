"""Unit tests for rule-based document classification and garbled text detection."""

import unittest

from extraction_worker.classifier import classify_document, is_garbled_text


class ClassifierTests(unittest.TestCase):
    def test_detects_garbled_pdf_text_and_routes_to_ocr(self) -> None:
        garbled = "(cid:12)(cid:45)(cid:88)(cid:99) \ufffd\ufffd\ufffd"
        self.assertTrue(is_garbled_text(garbled))
        res = classify_document(
            mime="application/pdf",
            data=b"%PDF-1.7",
            filename="form16.pdf",
            text_sample=garbled,
        )
        self.assertEqual(res.route_tier, "tier2_ocr")
        self.assertTrue(res.text_garbled)
        self.assertTrue(res.needs_review)

    def test_classifies_ais_json_and_digital_form16(self) -> None:
        ais = classify_document(
            mime="application/json",
            data=b'{"ais": {"tdsTcsDetails": []}}',
            filename="client_ais.json",
        )
        self.assertEqual(ais.doc_type, "ais_json")
        self.assertEqual(ais.route_tier, "tier0_structured")
        self.assertFalse(ais.needs_review)

        f16 = classify_document(
            mime="application/pdf",
            data=b"%PDF-1.7",
            filename="doc.pdf",
            text_sample="FORM NO. 16 PART B Certificate under section 203",
        )
        self.assertEqual(f16.doc_type, "form16_part_b")
        self.assertEqual(f16.route_tier, "tier1_digital_pdf")

    def test_flags_mismatch_without_silent_reclassification(self) -> None:
        res = classify_document(
            mime="application/pdf",
            data=b"%PDF-1.7",
            filename="upload.pdf",
            text_sample="FORM NO. 16 PART B Certificate under section 203",
            declared_doc_type="bank_statement",
        )
        self.assertTrue(res.needs_review)
        self.assertTrue(any("Possible mismatch" in r for r in res.reasons))

    def test_blocks_aadhaar_card_uploads(self) -> None:
        res = classify_document(
            mime="image/jpeg",
            data=b"\xff\xd8\xff",
            filename="my_aadhaar_front.jpg",
        )
        self.assertTrue(res.is_aadhaar_card)
        self.assertEqual(res.route_tier, "quarantine_aadhaar")

    def test_does_not_classify_statistics_filename_as_tis(self) -> None:
        res = classify_document(
            mime="application/json",
            data=b'{"rows": []}',
            filename="statistics_export.json",
        )
        self.assertEqual(res.doc_type, "general")

    def test_detects_aadhaar_from_ocr_text_without_filename_hint(self) -> None:
        res = classify_document(
            mime="image/png",
            data=b"\x89PNG\r\n\x1a\n",
            filename="IMG_2044.png",
            text_sample="Unique Identification Authority of India UIDAI",
        )
        self.assertTrue(res.is_aadhaar_card)
        self.assertEqual(res.route_tier, "quarantine_aadhaar")


if __name__ == "__main__":
    unittest.main()
