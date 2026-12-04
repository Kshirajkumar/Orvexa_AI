"""Unit tests for Tier 3 LLM mapper: source verification, retry, and prompt injection."""

import json
import unittest

from extraction_worker.llm_mapper import explain_findings, map_with_llm
from extraction_worker.reconciler import ReconciliationFinding


class LlmMapperTests(unittest.TestCase):
    def test_rejects_hallucinated_value_without_matching_source_text(self) -> None:
        doc_text = "Employee: Rohan Verma\nGross Salary: 12,50,000"
        llm_resp = json.dumps({
            "fields": {
                "gross_salary": {
                    "value": 1250000,
                    "raw_value": "12,50,000",
                    "source_text": "Gross Salary: 12,50,000",
                    "confidence": 0.95,
                },
                "total_tds": {
                    "value": 99999,
                    "raw_value": "99,999",
                    "source_text": "Total TDS: 99,999",  # NOT in doc_text!
                    "confidence": 0.99,
                },
            }
        })
        records = map_with_llm(
            doc_id="doc_1",
            doc_type="salary_slip",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            document_text=doc_text,
            allowed_fields={"gross_salary": "number", "total_tds": "number"},
            llm_fn=lambda _p: llm_resp,
        )
        by_field = {r.field: r for r in records}
        self.assertEqual(by_field["gross_salary"].value, 1250000.0)
        self.assertIsNone(by_field["total_tds"].value)
        self.assertEqual(by_field["total_tds"].validation[0].status, "fail")

    def test_retries_once_on_invalid_json_then_succeeds(self) -> None:
        calls = {"n": 0}

        def flaky_llm(_prompt: str) -> str:
            calls["n"] += 1
            if calls["n"] == 1:
                return "not-json"
            return json.dumps({
                "fields": {
                    "pan": {
                        "value": "ABCPE1234F",
                        "raw_value": "ABCPE1234F",
                        "source_text": "PAN ABCPE1234F",
                        "confidence": 0.92,
                    }
                }
            })

        records = map_with_llm(
            doc_id="doc_2",
            doc_type="salary_slip",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            document_text="PAN ABCPE1234F",
            allowed_fields={"pan": "string"},
            llm_fn=flaky_llm,
        )
        self.assertEqual(calls["n"], 2)
        self.assertEqual(records[0].value, "ABCPE1234F")

    def test_explain_findings_never_mutates_values(self) -> None:
        findings = [
            ReconciliationFinding(
                rule="form16_vs_ais_tds_by_tan",
                status="CONFLICT",
                field="total_tds",
                message="TDS mismatch for TAN BLRA12345B: Form 16 (140000) vs AIS (150000).",
            )
        ]
        explained = explain_findings(findings)
        self.assertEqual(len(explained), 1)
        self.assertEqual(explained[0]["status"], "CONFLICT")
        self.assertIn("140000", explained[0]["explanation"])


if __name__ == "__main__":
    unittest.main()
