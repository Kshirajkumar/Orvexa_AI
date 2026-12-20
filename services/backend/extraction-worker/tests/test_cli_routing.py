"""Regression tests for choosing the deterministic PDF and OCR extraction tiers."""

import tempfile
import unittest
import os
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from extraction_worker.cli import main, run_extraction
from extraction_worker.extractors.digital_pdf import PdfPasswordRequiredError
from extraction_worker.models import CanonicalRecord, SourceLocation, ValidationEntry


class CliRoutingTests(unittest.TestCase):
    def test_digital_pdf_text_is_classified_and_uses_tier1_records(self) -> None:
        record = CanonicalRecord(
            doc_id="doc_pdf",
            doc_type="form16_part_b",
            client_id="client_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            field="gross_salary",
            value=1250000.0,
            raw_value="12,50,000",
            source=SourceLocation(page=1, bbox=None, text="Gross Salary: 12,50,000"),
            method="pdf_text",
            engine_version="test",
            pipeline_version="test",
            validation=[ValidationEntry(rule="test", status="pass")],
        )
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(b"%PDF-1.7\n")
            input_path = Path(tmp.name)

        try:
            with patch(
                "extraction_worker.cli.extract_digital_pdf",
                return_value=([record], "FORM NO. 16 PART B\nGross Salary: 12,50,000"),
            ) as digital_pdf, patch("extraction_worker.cli.extract_ocr") as ocr:
                result = run_extraction(
                    input_path,
                    doc_id="doc_pdf",
                    client_id="client_1",
                    firm_id="firm_1",
                    fy="2025-26",
                    ay="2026-27",
                    doc_type="form16_part_b",
                )

            self.assertEqual(result["classification"]["route_tier"], "tier1_digital_pdf")
            self.assertEqual(result["records"][0]["field"], "gross_salary")
            digital_pdf.assert_called_once()
            ocr.assert_not_called()
        finally:
            input_path.unlink(missing_ok=True)

    def test_pdf_without_a_text_layer_is_sent_to_ocr(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(b"%PDF-1.7\n")
            input_path = Path(tmp.name)

        try:
            with patch.dict(os.environ, {"ORVEXA_OCR_ENABLED": "true"}), patch("extraction_worker.cli.extract_digital_pdf", return_value=([], "")), patch(
                "extraction_worker.cli.extract_ocr", return_value=([], "")
            ) as ocr:
                result = run_extraction(
                    input_path,
                    doc_id="doc_scan",
                    client_id="client_1",
                    firm_id="firm_1",
                    fy="2025-26",
                    ay="2026-27",
                    doc_type="general",
                )

            self.assertEqual(result["classification"]["route_tier"], "tier2_ocr")
            ocr.assert_called_once()
        finally:
            input_path.unlink(missing_ok=True)

    def test_ocr_tier_fails_closed_when_worker_has_no_ocr_capacity_flag(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
            tmp.write(b"\x89PNG\r\n\x1a\n")
            input_path = Path(tmp.name)
        try:
            with patch.dict(os.environ, {"ORVEXA_OCR_ENABLED": "false"}), patch(
                "extraction_worker.cli.extract_ocr"
            ) as ocr:
                result = run_extraction(
                    input_path,
                    doc_id="doc_scan_disabled",
                    client_id="client_1",
                    firm_id="firm_1",
                    fy="2025-26",
                    ay="2026-27",
                )
            self.assertEqual(result["pipeline_state"], "FAILED")
            self.assertEqual(result["error"]["code"], "OCR_DISABLED_ON_CURRENT_WORKER")
            ocr.assert_not_called()
        finally:
            input_path.unlink(missing_ok=True)

    def test_password_protected_pdf_still_returns_awaiting_password(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(b"%PDF-1.7\n")
            input_path = Path(tmp.name)

        try:
            with patch(
                "extraction_worker.cli.extract_digital_pdf",
                side_effect=PdfPasswordRequiredError(),
            ), patch("extraction_worker.cli.extract_ocr") as ocr:
                result = run_extraction(
                    input_path,
                    doc_id="doc_locked",
                    client_id="client_1",
                    firm_id="firm_1",
                    fy="2025-26",
                    ay="2026-27",
                    doc_type="general",
                )

            self.assertEqual(result["pipeline_state"], "AWAITING_PASSWORD")
            self.assertEqual(result["error"]["code"], "AWAITING_PASSWORD")
            ocr.assert_not_called()
        finally:
            input_path.unlink(missing_ok=True)

    def test_generic_named_image_is_quarantined_after_ocr_detects_aadhaar(self) -> None:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
            tmp.write(b"\x89PNG\r\n\x1a\n")
            input_path = Path(tmp.name)

        try:
            with patch.dict(os.environ, {"ORVEXA_OCR_ENABLED": "true"}), patch("extraction_worker.cli.extract_ocr", return_value=([], "Unique Identification Authority of India UIDAI")):
                result = run_extraction(
                    input_path,
                    doc_id="doc_aadhaar",
                    client_id="client_1",
                    firm_id="firm_1",
                    fy="2025-26",
                    ay="2026-27",
                    doc_type="general",
                )

            self.assertEqual(result["pipeline_state"], "QUARANTINED")
            self.assertEqual(result["error"]["code"], "AADHAAR_UPLOAD_BLOCKED")
        finally:
            input_path.unlink(missing_ok=True)

    def test_cli_consumes_pdf_password_from_ephemeral_environment(self) -> None:
        output = StringIO()
        with patch.dict(os.environ, {"ORVEXA_PDF_PASSWORD": "attempt-only-password"}):
            with patch("extraction_worker.cli.run_extraction", return_value={"pipeline_state": "EXTRACTED"}) as run:
                with redirect_stdout(output):
                    exit_code = main([
                        "--input", "source.pdf",
                        "--doc-id", "doc",
                        "--client-id", "client",
                        "--firm-id", "firm",
                        "--fy", "2025-26",
                        "--ay", "2026-27",
                    ])
                self.assertNotIn("ORVEXA_PDF_PASSWORD", os.environ)

        self.assertEqual(exit_code, 0)
        self.assertEqual(run.call_args.kwargs["pdf_password"], "attempt-only-password")


if __name__ == "__main__":
    unittest.main()
