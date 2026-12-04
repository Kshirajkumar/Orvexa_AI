"""Tier 0 deterministic parser for Income Tax Portal AIS / TIS JSON files."""

import json
from typing import Any

from .. import PIPELINE_VERSION
from ..models import CanonicalRecord, SourceLocation, ValidationEntry
from ..normalizer import normalize_indian_amount

ENGINE_VERSION = "python-json@std"


def extract_ais_json(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "ais_json",
) -> list[CanonicalRecord]:
    """Parse Income Tax Portal AIS/TIS JSON into CanonicalRecord items."""
    payload = json.loads(data.decode("utf-8-sig"))
    if not isinstance(payload, dict):
        raise ValueError("AIS/TIS JSON root must be an object.")

    records: list[CanonicalRecord] = []

    def add_record(field_name: str, value: Any, raw_value: Any, snippet: str) -> None:
        records.append(
            CanonicalRecord(
                doc_id=doc_id,
                doc_type=doc_type,
                client_id=client_id,
                firm_id=firm_id,
                fy=fy,
                ay=ay,
                field=field_name,
                value=value,
                raw_value=None if raw_value is None else str(raw_value),
                currency="INR" if isinstance(value, (int, float)) else None,
                source=SourceLocation(page=None, bbox=None, text=snippet),
                method="json_parse",
                engine_version=ENGINE_VERSION,
                pipeline_version=PIPELINE_VERSION,
                validation=[ValidationEntry(rule="ais_json_schema", status="pass")],
                status="VALID" if value is not None else "MISSING",
            )
        )

    # Support both nested {"ais": {...}} and flat portal structures
    root = payload.get("ais") if isinstance(payload.get("ais"), dict) else payload
    header = root.get("header") if isinstance(root.get("header"), dict) else root

    pan = header.get("pan") or root.get("pan") or payload.get("pan")
    if pan:
        add_record("pan", str(pan).strip().upper(), pan, f"pan={pan}")

    name = header.get("taxpayerName") or header.get("name") or root.get("name")
    if name:
        add_record("taxpayer_name", str(name).strip(), name, f"taxpayerName={name}")

    tds_entries = root.get("tdsTcsDetails") or root.get("tds_details") or []
    if isinstance(tds_entries, list) and tds_entries:
        normalized_tds: list[dict[str, Any]] = []
        total_tds = 0.0
        for entry in tds_entries:
            if not isinstance(entry, dict):
                continue
            tan = str(entry.get("tan") or entry.get("deductorTan") or "").strip().upper()
            amt_raw = entry.get("tdsDeposited") or entry.get("tdsDeducted") or entry.get("amount") or 0
            amt = normalize_indian_amount(str(amt_raw))
            tds_val = amt.value if amt.is_valid and amt.value is not None else 0.0
            total_tds += tds_val
            normalized_tds.append({
                "tan": tan,
                "deductor_name": str(entry.get("deductorName") or "").strip(),
                "tds_deposited": tds_val,
                "section": str(entry.get("section") or "").strip(),
            })
        add_record("tds_entries", normalized_tds, f"{len(normalized_tds)} entries", "tdsTcsDetails")
        add_record("tds_total", round(total_tds, 2), str(round(total_tds, 2)), f"tds_total={round(total_tds, 2)}")

    sft_entries = root.get("sftDetails") or root.get("sft") or []
    if isinstance(sft_entries, list) and sft_entries:
        interest_total = 0.0
        dividend_total = 0.0
        for entry in sft_entries:
            if not isinstance(entry, dict):
                continue
            code = str(entry.get("informationCode") or entry.get("category") or "").upper()
            amt = normalize_indian_amount(str(entry.get("reportedValue") or entry.get("amount") or 0))
            val = amt.value if amt.is_valid and amt.value is not None else 0.0
            if "INTEREST" in code or "SFT-016" in code:
                interest_total += val
            elif "DIVIDEND" in code or "SFT-015" in code:
                dividend_total += val
        if interest_total > 0:
            add_record("ais_interest_income", round(interest_total, 2), str(round(interest_total, 2)), "sftDetails.interest")
        if dividend_total > 0:
            add_record("ais_dividend_income", round(dividend_total, 2), str(round(dividend_total, 2)), "sftDetails.dividend")

    return records
