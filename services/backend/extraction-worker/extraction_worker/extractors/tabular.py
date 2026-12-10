"""Tier 0 deterministic CSV and Excel tabular extractors."""

import codecs
import csv
from datetime import date, datetime
from decimal import Decimal
import io
from typing import Any, Optional

from .. import PIPELINE_VERSION
from ..models import CanonicalRecord, SourceLocation, ValidationEntry
from ..normalizer import normalize_indian_amount, normalize_indian_date

CSV_ENGINE_VERSION = "python-csv@std"
EXCEL_ENGINE_VERSION = "openpyxl@optional"
TOTAL_ROW_MARKERS = frozenset({"total", "grand total", "sub total", "subtotal", "closing total"})


def json_safe_value(value: Any) -> Any:
    """Convert common Excel scalar values into stable JSON-compatible values."""
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, tuple):
        return [json_safe_value(item) for item in value]
    if isinstance(value, list):
        return [json_safe_value(item) for item in value]
    if isinstance(value, dict):
        return {str(key): json_safe_value(item) for key, item in value.items()}
    return value


def decode_csv_bytes(data: bytes) -> str:
    """Decode CSV bytes handling UTF-8 BOM, UTF-8, and Latin-1."""
    if data.startswith(codecs.BOM_UTF8):
        return data[len(codecs.BOM_UTF8):].decode("utf-8")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1")


def detect_csv_delimiter(sample_text: str) -> str:
    """Detect CSV delimiter per file; fail loudly if ambiguous or empty."""
    lines = [line for line in sample_text.splitlines() if line.strip()][:10]
    if not lines:
        raise ValueError("CSV file contains no non-empty rows.")
    header = lines[0]
    candidates = [",", ";", "\t", "|"]
    counts = {delim: header.count(delim) for delim in candidates}
    non_zero = [(delim, cnt) for delim, cnt in counts.items() if cnt > 0]
    if not non_zero:
        raise ValueError("Could not detect CSV delimiter in header row.")
    non_zero.sort(key=lambda pair: pair[1], reverse=True)
    if len(non_zero) > 1 and non_zero[0][1] == non_zero[1][1]:
        raise ValueError(f"Ambiguous CSV delimiter between {non_zero[0][0]!r} and {non_zero[1][0]!r}.")
    return non_zero[0][0]


def is_totals_row(row: dict[str, Any]) -> bool:
    """Detect summary/totals rows mixed into tabular data."""
    for val in row.values():
        text = str(val or "").strip().lower()
        if text in TOTAL_ROW_MARKERS or text.startswith("total "):
            return True
    return False


def extract_csv_records(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "bank_statement",
) -> list[CanonicalRecord]:
    """Parse CSV into normalized rows, skipping totals rows and validating dates/amounts."""
    text = decode_csv_bytes(data)
    delimiter = detect_csv_delimiter(text)
    reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
    if not reader.fieldnames:
        raise ValueError("CSV header row is missing.")

    cleaned_rows: list[dict[str, Any]] = []
    skipped_totals = 0
    for idx, raw_row in enumerate(reader, start=2):
        row = {str(k).strip(): (v.strip() if isinstance(v, str) else v) for k, v in raw_row.items() if k is not None}
        if not any(str(v or "").strip() for v in row.values()):
            continue
        if is_totals_row(row):
            skipped_totals += 1
            continue
        normalized_row: dict[str, Any] = {"_row": idx}
        for key, val in row.items():
            lowered = key.lower()
            if any(token in lowered for token in ("amount", "debit", "credit", "balance", "withdrawal", "deposit", "gain", "pnl")):
                if str(val or "").strip():
                    amt = normalize_indian_amount(str(val))
                    normalized_row[key] = amt.value if amt.is_valid else val
                else:
                    normalized_row[key] = 0.0
            elif "date" in lowered and str(val or "").strip():
                dt = normalize_indian_date(str(val), fy=fy)
                normalized_row[key] = dt.iso_date if dt.iso_date else val
            else:
                normalized_row[key] = val
        cleaned_rows.append(normalized_row)

    validations = [ValidationEntry(rule="csv_delimiter_detected", status="pass", message=f"delimiter={delimiter!r}")]
    if skipped_totals:
        validations.append(ValidationEntry(rule="totals_rows_excluded", status="pass", message=f"Excluded {skipped_totals} totals row(s)."))

    return [
        CanonicalRecord(
            doc_id=doc_id,
            doc_type=doc_type,
            client_id=client_id,
            firm_id=firm_id,
            fy=fy,
            ay=ay,
            field="rows",
            value=cleaned_rows,
            raw_value=f"{len(cleaned_rows)} rows",
            currency=None,
            source=SourceLocation(page=None, bbox=None, text=f"CSV header: {','.join(reader.fieldnames)}"),
            method="csv_parse",
            engine_version=CSV_ENGINE_VERSION,
            pipeline_version=PIPELINE_VERSION,
            validation=validations,
            status="VALID" if cleaned_rows else "NEEDS_REVIEW",
        )
    ]


def extract_excel_records(
    data: bytes,
    *,
    doc_id: str,
    client_id: str,
    firm_id: str,
    fy: str,
    ay: str,
    doc_type: str = "bank_statement",
    workbook_loader: Optional[Any] = None,
) -> list[CanonicalRecord]:
    """Parse visible Excel sheets, skipping totals rows and flagging uncached formulas."""
    if workbook_loader is None:
        try:
            import openpyxl  # type: ignore
        except ImportError as exc:
            raise RuntimeError("openpyxl is required for Excel extraction.") from exc
        wb_formulas = openpyxl.load_workbook(io.BytesIO(data), data_only=False, read_only=True)
        wb_values = openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=True)
    else:
        wb_formulas, wb_values = workbook_loader(data)

    all_rows: list[dict[str, Any]] = []
    uncached_formulas = 0
    hidden_skipped = 0

    for sheet_name in wb_values.sheetnames:
        ws_val = wb_values[sheet_name]
        ws_frm = wb_formulas[sheet_name]
        if getattr(ws_val, "sheet_state", "visible") != "visible":
            hidden_skipped += 1
            continue

        val_rows = list(ws_val.iter_rows(values_only=True))
        frm_rows = list(ws_frm.iter_rows(values_only=True))
        if not val_rows:
            continue

        headers = []
        header_counts: dict[str, int] = {}
        for cell in val_rows[0]:
            base = str(cell or "").strip()
            if not base:
                headers.append("")
                continue
            header_counts[base] = header_counts.get(base, 0) + 1
            headers.append(base if header_counts[base] == 1 else f"{base}_{header_counts[base]}")
        for r_idx, row_vals in enumerate(val_rows[1:], start=2):
            frm_vals = frm_rows[r_idx - 1] if r_idx - 1 < len(frm_rows) else ()
            row_dict: dict[str, Any] = {"_sheet": sheet_name, "_row": r_idx}
            for c_idx, header in enumerate(headers):
                if not header:
                    continue
                val = row_vals[c_idx] if c_idx < len(row_vals) else None
                frm = frm_vals[c_idx] if c_idx < len(frm_vals) else None
                if isinstance(frm, str) and frm.startswith("=") and val is None:
                    uncached_formulas += 1
                row_dict[header] = json_safe_value(val)
            if not any(v is not None and str(v).strip() for k, v in row_dict.items() if not k.startswith("_")):
                continue
            if is_totals_row({k: v for k, v in row_dict.items() if not k.startswith("_")}):
                continue
            all_rows.append(row_dict)

    validations = [ValidationEntry(rule="hidden_sheets_skipped", status="pass", message=f"Skipped {hidden_skipped} hidden sheet(s).")]
    status = "VALID"
    if uncached_formulas > 0:
        validations.append(
            ValidationEntry(
                rule="uncached_excel_formulas",
                status="warn",
                message=f"Found {uncached_formulas} formula cell(s) without cached values.",
            )
        )
        status = "NEEDS_REVIEW"

    return [
        CanonicalRecord(
            doc_id=doc_id,
            doc_type=doc_type,
            client_id=client_id,
            firm_id=firm_id,
            fy=fy,
            ay=ay,
            field="rows",
            value=all_rows,
            raw_value=f"{len(all_rows)} rows",
            currency=None,
            source=SourceLocation(page=None, bbox=None, text=f"Sheets parsed: {len(wb_values.sheetnames) - hidden_skipped}"),
            method="excel_parse",
            engine_version=EXCEL_ENGINE_VERSION,
            pipeline_version=PIPELINE_VERSION,
            validation=validations,
            status=status,
        )
    ]
