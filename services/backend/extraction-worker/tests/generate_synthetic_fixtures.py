"""Deterministic synthetic golden-set generator (zero real PII).

Generates synthetic AIS JSON and Bank Statement CSV test fixtures with known
expected values and fake PANs for offline regression testing.
"""

import json
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent / "synthetic_fixtures"


def generate() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # 1. Synthetic AIS JSON (fake PAN with non-real pattern)
    ais_data = {
        "ais": {
            "header": {"pan": "FAKEP0000Z", "taxpayerName": "Synthetic Taxpayer One"},
            "tdsTcsDetails": [
                {"tan": "FAKE10000A", "deductorName": "Synthetic Employer Pvt Ltd", "tdsDeposited": "1,25,000", "section": "192"}
            ],
            "sftDetails": [
                {"informationCode": "SFT-016 Interest", "reportedValue": "18,500"}
            ],
        }
    }
    (OUT_DIR / "synthetic_ais.json").write_text(json.dumps(ais_data, indent=2), encoding="utf-8")

    # 2. Synthetic Bank Statement CSV (known opening + credits - debits = closing)
    csv_lines = [
        "Date,Narration,Debit,Credit,Balance",
        "01/04/2025,Opening Balance,0,0,50000.00",
        "15/04/2025,Salary Credit,0,100000.00,150000.00",
        "20/04/2025,Rent Payment,25000.00,0,125000.00",
        "Total,,25000.00,100000.00,125000.00",
    ]
    (OUT_DIR / "synthetic_bank.csv").write_text("\n".join(csv_lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    generate()
