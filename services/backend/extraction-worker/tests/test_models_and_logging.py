"""Tests for normalized [0..1] bbox coordinates, CanonicalRecord, and PII log redaction."""

import logging
import tempfile
import unittest
from pathlib import Path

from extraction_worker.cli import run_extraction
from extraction_worker.logging_utils import PIIRedactingFilter, redact_mapping, redact_text
from extraction_worker.models import CanonicalRecord, SourceDimensions, SourceLocation, ValidationEntry, normalize_bbox


class ModelsAndLoggingTests(unittest.TestCase):
    def test_normalize_bbox_clamps_to_unit_square(self) -> None:
        self.assertEqual(normalize_bbox(100, 200, 300, 400, 1000, 800), [0.1, 0.25, 0.3, 0.5])
        self.assertEqual(normalize_bbox(-10, 0, 1200, 900, 1000, 800), [0.0, 0.0, 1.0, 1.0])
        with self.assertRaises(ValueError):
            normalize_bbox(0, 0, 10, 10, 0, 100)

    def test_canonical_record_to_dict(self) -> None:
        rec = CanonicalRecord(
            doc_id="doc_8f2c",
            doc_type="form16_part_b",
            client_id="cli_102",
            firm_id="firm_01",
            fy="2025-26",
            ay="2026-27",
            field="gross_salary",
            value=1250000.0,
            raw_value="12,50,000",
            source=SourceLocation(
                page=2,
                bbox=[0.4, 0.5, 0.7, 0.55],
                text="Gross Salary 12,50,000",
                page_rotation=0,
                source_dimensions=SourceDimensions(width=595, height=842, unit="pt"),
            ),
            method="pdf_text",
            engine_version="pdfplumber@0.11.4",
            pipeline_version="2026.12.1",
            validation=[ValidationEntry(rule="salary_components_sum", status="pass")],
            status="NEEDS_REVIEW",
        )
        data = rec.to_dict()
        self.assertEqual(data["value"], 1250000.0)
        self.assertEqual(data["source"]["bbox"], [0.4, 0.5, 0.7, 0.55])
        self.assertEqual(data["validation"], [{"rule": "salary_components_sum", "status": "pass"}])

    def test_pii_redaction_strips_pan_aadhaar_account_and_amounts(self) -> None:
        masked = redact_text("PAN ABCDE1234F Aadhaar 1234 5678 9012 Acct 987654321012")
        self.assertNotIn("ABCDE1234F", masked)
        self.assertNotIn("1234 5678 9012", masked)
        self.assertNotIn("987654321012", masked)

        mapped = redact_mapping({"doc_id": "doc_1", "pan": "ABCDE1234F", "gross_salary": 1250000})
        self.assertEqual(mapped["doc_id"], "doc_1")
        self.assertEqual(mapped["pan"], "[redacted]")
        self.assertEqual(mapped["gross_salary"], "[redacted]")

        record = logging.LogRecord("test", logging.INFO, "", 0, "Failed for PAN ABCDE1234F", (), None)
        PIIRedactingFilter().filter(record)
        self.assertNotIn("ABCDE1234F", record.msg)

    def test_cli_run_extraction_skeleton(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tmp:
            tmp.write(b'{"ais": {"tdsTcsDetails": []}}')
            tmp_path = Path(tmp.name)
        try:
            res = run_extraction(
                tmp_path,
                doc_id="doc_1",
                client_id="cli_1",
                firm_id="firm_1",
                fy="2025-26",
                ay="2026-27",
                doc_type="ais_json",
            )
            self.assertEqual(res["doc_id"], "doc_1")
            self.assertEqual(res["pipeline_state"], "EXTRACTED")
            self.assertEqual(res["classification"]["route_tier"], "tier0_structured")
            self.assertEqual(res["records"], [])
        finally:
            tmp_path.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
