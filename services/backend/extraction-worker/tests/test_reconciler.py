"""Planted-error tests for single-document validation and cross-document reconciliation."""

import unittest

from extraction_worker.reconciler import reconcile_client_case, validate_bank_roll_forward, validate_pan


class ReconcilerTests(unittest.TestCase):
    def test_pan_fourth_char_and_profile_mismatch(self) -> None:
        # 'C' = Company, not 'P' = Individual
        findings = validate_pan("ABCCD1234F", expected_pan="ABCPE1234F", require_individual=True)
        rules = {f.rule for f in findings}
        self.assertIn("pan_holder_type", rules)
        self.assertIn("pan_profile_match", rules)

    def test_bank_roll_forward_catches_missed_row(self) -> None:
        findings = validate_bank_roll_forward(
            doc_id="doc_bank",
            opening_balance=10000.0,
            closing_balance=25000.0,
            rows=[
                {"Credit": 5000.0, "Debit": 0.0, "Balance": 15000.0},
                # Missing a 10,000 credit row -> closing is 25,000 but roll-forward is 15,000
            ],
        )
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0].status, "CONFLICT")
        self.assertEqual(findings[0].rule, "bank_statement_roll_forward")

    def test_cross_doc_reconciliation_catches_all_planted_errors(self) -> None:
        findings = reconcile_client_case(
            fy="2025-26",
            profile_pan="ABCPE1234F",
            profile_name="Rohan Verma",
            documents=[
                {
                    "doc_id": "doc_ais",
                    "doc_type": "ais_json",
                    "fields": {
                        "pan": "ABCPE1234F",
                        "taxpayer_name": "Rohan Verma",
                        "tds_entries": [{"tan": "BLRA12345B", "tds_deposited": 150000.0}],
                        "ais_interest_income": 25000.0,
                    },
                },
                {
                    "doc_id": "doc_f16",
                    "doc_type": "form16_part_b",
                    "fields": {
                        "pan": "ABCPE1234F",
                        "employee_name": "Completely Different Name",
                        "employer_tan": "BLRA12345B",
                        "gross_salary": 1250000.0,
                        "standard_deduction": 75000.0,
                        "income_from_salary": 1200000.0,  # planted math error (expected 1175000)
                        "total_tds": 140000.0,  # planted TAN mismatch vs AIS 150000
                    },
                },
                {
                    "doc_id": "doc_int",
                    "doc_type": "interest_certificate",
                    "fields": {
                        "interest_amount": 18000.0,  # planted mismatch vs AIS 25000
                        "document_date": "15/05/2024",  # planted outside FY 2025-26
                    },
                },
                {
                    "doc_id": "doc_broker",
                    "doc_type": "broker_capital_gains",
                    "fields": {"total_capital_gains": 90000.0},
                },
                {
                    "doc_id": "doc_cas",
                    "doc_type": "mutual_fund_cas",
                    "fields": {"total_capital_gains": 75000.0},  # planted mismatch vs broker
                },
            ],
        )
        rules = {f.rule for f in findings}
        self.assertIn("form16_salary_components_sum", rules)
        self.assertIn("form16_vs_ais_tds_by_tan", rules)
        self.assertIn("interest_vs_ais_reconciliation", rules)
        self.assertIn("broker_cg_vs_cas", rules)
        self.assertIn("taxpayer_name_match", rules)
        self.assertIn("document_date_in_fy", rules)


if __name__ == "__main__":
    unittest.main()
