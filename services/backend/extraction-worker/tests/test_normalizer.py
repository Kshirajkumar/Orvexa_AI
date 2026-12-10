"""Unit tests for Indian number, negative, date, and FY/AY normalization."""

import unittest

from extraction_worker.normalizer import (
    fy_to_ay,
    normalize_indian_amount,
    normalize_indian_date,
)


class NormalizerTests(unittest.TestCase):
    def test_normalizes_unicode_rupee_prefix(self) -> None:
        result = normalize_indian_amount("₹ 5,00,000")
        self.assertTrue(result.is_valid)
        self.assertEqual(result.value, 500000.0)
    def test_parses_indian_lakhs_crores_and_currency(self) -> None:
        res = normalize_indian_amount("₹ 12,50,000.50")
        self.assertTrue(res.is_valid)
        self.assertEqual(res.value, 1250000.50)

        crore = normalize_indian_amount("Rs. 1,25,00,000")
        self.assertTrue(crore.is_valid)
        self.assertEqual(crore.value, 12500000.0)

    def test_parses_parentheses_and_cr_dr_negatives(self) -> None:
        self.assertEqual(normalize_indian_amount("(1,200)").value, -1200.0)
        self.assertEqual(normalize_indian_amount("1,200 Dr").value, -1200.0)
        self.assertEqual(normalize_indian_amount("1,200 CR").value, 1200.0)
        self.assertFalse(normalize_indian_amount("-(100)").is_valid)

    def test_fy_to_ay_conversion(self) -> None:
        self.assertEqual(fy_to_ay("2025-26"), "2026-27")
        with self.assertRaises(ValueError):
            fy_to_ay("2025-28")

    def test_date_disambiguation_never_silently_guesses_when_ambiguous(self) -> None:
        # 25/04/2025 can only be dd/mm
        unambiguous = normalize_indian_date("25/04/2025", fy="2025-26")
        self.assertEqual(unambiguous.iso_date, "2025-04-25")
        self.assertFalse(unambiguous.ambiguous)
        self.assertTrue(unambiguous.in_fy)

        # 05/04/2025 in FY 2025-26 (Apr 1 2025 .. Mar 31 2026) -> both 2025-04-05 and 2025-05-04 are in FY -> ambiguous!
        ambig = normalize_indian_date("05/04/2025", fy="2025-26")
        self.assertIsNone(ambig.iso_date)
        self.assertTrue(ambig.ambiguous)

        # 01/02/2025 in FY 2025-26 -> neither is in FY -> still ambiguous unless prefer_day_first set
        self.assertTrue(normalize_indian_date("01/02/2025", fy="2025-26").ambiguous)

        # 15/03/2026 in FY 2025-26 -> in_fy=True
        mar = normalize_indian_date("15/03/2026", fy="2025-26")
        self.assertEqual(mar.iso_date, "2026-03-15")
        self.assertTrue(mar.in_fy)


if __name__ == "__main__":
    unittest.main()
