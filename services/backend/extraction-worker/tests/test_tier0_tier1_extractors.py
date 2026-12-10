"""Unit tests for Tier 0 (AIS JSON, CSV, Excel) and Tier 1 (Digital PDF) extractors."""

import codecs
import json
import unittest

from extraction_worker.extractors.ais_json import extract_ais_json
from extraction_worker.extractors.digital_pdf import PdfPasswordRequiredError, extract_digital_pdf
from extraction_worker.extractors.tabular import extract_csv_records, extract_excel_records


class _FakeSheet:
    def __init__(self, rows, sheet_state="visible"):
        self._rows = rows
        self.sheet_state = sheet_state

    def iter_rows(self, values_only=True):
        return iter(self._rows)


class _FakeWorkbook:
    def __init__(self, sheets):
        self._sheets = sheets
        self.sheetnames = list(sheets.keys())

    def __getitem__(self, name):
        return self._sheets[name]


class _FakePdfPage:
    width = 595.0
    height = 842.0
    rotation = 0

    def extract_text(self):
        return "FORM NO. 16 PART B\nPAN of the Employee: ABCDE1234F\nTAN of the Deductor: BLRA12345B\nGross Salary: 12,50,000\nTotal TDS: 1,50,000"

    def extract_words(self):
        return [
            {"text": "ABCDE1234F", "x0": 200.0, "top": 100.0, "x1": 300.0, "bottom": 115.0},
            {"text": "12,50,000", "x0": 400.0, "top": 300.0, "x1": 500.0, "bottom": 315.0},
        ]


class _FakePdfDoc:
    pages = [_FakePdfPage()]

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class Tier0Tier1Tests(unittest.TestCase):
    def test_extracts_ais_json_deterministically(self) -> None:
        payload = {
            "ais": {
                "header": {"pan": "ABCDE1234F", "taxpayerName": "Rohan Verma"},
                "tdsTcsDetails": [
                    {"tan": "BLRA12345B", "deductorName": "Acme Corp", "tdsDeposited": "1,50,000", "section": "192"},
                ],
                "sftDetails": [
                    {"informationCode": "SFT-016 Interest", "reportedValue": "14,250.50"},
                ],
            }
        }
        records = extract_ais_json(
            json.dumps(payload).encode("utf-8"),
            doc_id="doc_ais",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
        )
        by_field = {r.field: r for r in records}
        self.assertEqual(by_field["pan"].value, "ABCDE1234F")
        self.assertEqual(by_field["tds_total"].value, 150000.0)
        self.assertEqual(by_field["ais_interest_income"].value, 14250.50)
        self.assertEqual(by_field["tds_total"].method, "json_parse")

    def test_extracts_csv_with_bom_semicolon_and_skips_totals_row(self) -> None:
        csv_text = "Date;Description;Debit;Credit;Balance\n01/04/2025;Opening;0;0;10,000\n15/04/2025;Salary;0;1,00,000;1,10,000\nTotal;Summary;0;1,00,000;1,10,000\n"
        data = codecs.BOM_UTF8 + csv_text.encode("utf-8")
        records = extract_csv_records(
            data,
            doc_id="doc_csv",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
        )
        rows = records[0].value
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1]["Credit"], 100000.0)
        self.assertEqual(rows[1]["Date"], "2025-04-15")

    def test_excel_skips_hidden_sheets_totals_and_flags_uncached_formulas(self) -> None:
        def fake_loader(_data):
            wb_frm = _FakeWorkbook({
                "Transactions": _FakeSheet([["Date", "Amount"], ["2025-04-01", "=SUM(B2:B2)"], ["Total", 1000]]),
                "HiddenMeta": _FakeSheet([["Secret", "Val"], ["x", 1]], sheet_state="hidden"),
            })
            wb_val = _FakeWorkbook({
                "Transactions": _FakeSheet([["Date", "Amount"], ["2025-04-01", None], ["Total", 1000]]),
                "HiddenMeta": _FakeSheet([["Secret", "Val"], ["x", 1]], sheet_state="hidden"),
            })
            return wb_frm, wb_val

        records = extract_excel_records(
            b"fake-xlsx",
            doc_id="doc_xlsx",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            workbook_loader=fake_loader,
        )
        self.assertEqual(records[0].status, "NEEDS_REVIEW")
        self.assertEqual(len(records[0].value), 1)
        self.assertTrue(any(v.rule == "uncached_excel_formulas" for v in records[0].validation))

    def test_digital_pdf_extracts_fields_with_normalized_bbox_and_handles_password(self) -> None:
        records, _ = extract_digital_pdf(
            b"%PDF-1.7",
            doc_id="doc_pdf",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            doc_type="form16_part_b",
            pdf_opener=lambda _d, _p: _FakePdfDoc(),
        )
        by_field = {r.field: r for r in records}
        self.assertEqual(by_field["pan"].value, "ABCDE1234F")
        self.assertEqual(by_field["gross_salary"].value, 1250000.0)
        self.assertEqual(by_field["gross_salary"].source.page, 1)
        self.assertIsNotNone(by_field["gross_salary"].source.bbox)
        for coord in by_field["gross_salary"].source.bbox:
            self.assertGreaterEqual(coord, 0.0)
            self.assertLessEqual(coord, 1.0)

        def locked_opener(_d, _p):
            raise RuntimeError("File is encrypted; incorrect password")

        with self.assertRaises(PdfPasswordRequiredError):
            extract_digital_pdf(
                b"%PDF-1.7",
                doc_id="doc_locked",
                client_id="cli_1",
                firm_id="firm_1",
                fy="2025-26",
                ay="2026-27",
                doc_type="mutual_fund_cas",
                pdf_opener=locked_opener,
            )

    def test_digital_pdf_amount_capture_does_not_join_adjacent_numbers(self) -> None:
        class AdjacentAmountPage(_FakePdfPage):
            def extract_text(self):
                return "Gross Salary: 5,00,000 50,000"

        class AdjacentAmountDoc(_FakePdfDoc):
            pages = [AdjacentAmountPage()]

        records, _ = extract_digital_pdf(
            b"%PDF-1.7",
            doc_id="doc_amount",
            client_id="cli_1",
            firm_id="firm_1",
            fy="2025-26",
            ay="2026-27",
            doc_type="form16_part_b",
            pdf_opener=lambda _d, _p: AdjacentAmountDoc(),
        )
        salary = next(record for record in records if record.field == "gross_salary")
        self.assertEqual(salary.value, 500000.0)


if __name__ == "__main__":
    unittest.main()
