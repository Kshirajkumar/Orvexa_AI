"""Deterministic single-document validation and cross-document reconciliation engine.

Never invents, fills, or silently overwrites values. Any rule failure or
cross-document mismatch emits a structured ConflictFinding / ValidationEntry
so the CA reviews both sources and decides.
"""

from dataclasses import dataclass, field
from difflib import SequenceMatcher
import re
from typing import Any, Optional

from .normalizer import normalize_indian_date

PAN_PATTERN = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")
TAN_PATTERN = re.compile(r"^[A-Z]{4}[0-9]{5}[A-Z]$")


@dataclass(frozen=True)
class ReconciliationFinding:
    rule: str
    status: str  # CONFLICT | NEEDS_REVIEW | VALID
    field: str
    message: str
    sources: list[dict[str, Any]] = field(default_factory=list)


def validate_pan(pan: str, *, expected_pan: Optional[str] = None, require_individual: bool = True) -> list[ReconciliationFinding]:
    """Validate PAN format, 4th-char holder type ('P' = individual), and profile match."""
    findings: list[ReconciliationFinding] = []
    cleaned = pan.strip().upper()
    if not PAN_PATTERN.match(cleaned):
        findings.append(
            ReconciliationFinding(
                rule="pan_format",
                status="NEEDS_REVIEW",
                field="pan",
                message=f"PAN '{cleaned}' does not match expected 10-character format.",
            )
        )
        return findings

    if require_individual and cleaned[3] != "P":
        findings.append(
            ReconciliationFinding(
                rule="pan_holder_type",
                status="CONFLICT",
                field="pan",
                message=f"PAN 4th character is '{cleaned[3]}', expected 'P' (Individual) for ITR-1/ITR-2.",
            )
        )

    if expected_pan and expected_pan.strip().upper() != cleaned:
        findings.append(
            ReconciliationFinding(
                rule="pan_profile_match",
                status="CONFLICT",
                field="pan",
                message="Document PAN does not match client profile PAN.",
                sources=[{"source": "document", "value": cleaned}, {"source": "client_profile", "value": expected_pan.strip().upper()}],
            )
        )
    return findings


def validate_bank_roll_forward(
    *,
    doc_id: str,
    opening_balance: float,
    closing_balance: float,
    rows: list[dict[str, Any]],
    tolerance: float = 1.0,
) -> list[ReconciliationFinding]:
    """Verify opening + credits - debits == closing across every parsed bank row."""
    findings: list[ReconciliationFinding] = []
    running = opening_balance
    total_credits = 0.0
    total_debits = 0.0

    for idx, row in enumerate(rows, start=1):
        credit = float(row.get("credit") or row.get("Credit") or row.get("deposit") or 0.0)
        debit = float(row.get("debit") or row.get("Debit") or row.get("withdrawal") or 0.0)
        total_credits += credit
        total_debits += debit
        running = round(running + credit - debit, 2)

        row_balance = row.get("balance") if "balance" in row else row.get("Balance")
        if row_balance is not None and abs(running - float(row_balance)) > tolerance:
            findings.append(
                ReconciliationFinding(
                    rule="bank_row_roll_forward",
                    status="CONFLICT",
                    field="closing_balance",
                    message=f"Row {idx} balance mismatch (expected {running}, got {row_balance}); possible missed row or page break.",
                    sources=[{"doc_id": doc_id, "row": idx, "expected": running, "actual": row_balance}],
                )
            )
            return findings

    expected_closing = round(opening_balance + total_credits - total_debits, 2)
    if abs(expected_closing - closing_balance) > tolerance:
        findings.append(
            ReconciliationFinding(
                rule="bank_statement_roll_forward",
                status="CONFLICT",
                field="closing_balance",
                message=f"Roll-forward mismatch: opening ({opening_balance}) + credits ({total_credits}) - debits ({total_debits}) = {expected_closing}, but closing balance is {closing_balance}.",
                sources=[{"doc_id": doc_id, "expected_closing": expected_closing, "closing_balance": closing_balance}],
            )
        )
    return findings


def validate_form16_math(doc_id: str, fields: dict[str, Any], *, tolerance: float = 50.0) -> list[ReconciliationFinding]:
    """Verify Form 16 salary components and quarterly TDS arithmetic."""
    findings: list[ReconciliationFinding] = []
    gross = fields.get("gross_salary")
    exempt = fields.get("allowances_exempt_u_s_10") or 0.0
    std_ded = fields.get("standard_deduction") or 0.0
    prof_tax = fields.get("professional_tax") or 0.0
    sal_income = fields.get("income_from_salary")

    if gross is not None and sal_income is not None:
        expected = float(gross) - float(exempt) - float(std_ded) - float(prof_tax)
        if abs(float(sal_income) - expected) > tolerance:
            findings.append(
                ReconciliationFinding(
                    rule="form16_salary_components_sum",
                    status="CONFLICT",
                    field="income_from_salary",
                    message=f"Income from salary ({sal_income}) does not equal gross salary minus deductions ({expected}).",
                    sources=[{"doc_id": doc_id, "expected": expected, "actual": sal_income}],
                )
            )

    quarterly = fields.get("quarterly_tds")
    total_tds = fields.get("total_tds")
    if isinstance(quarterly, list) and quarterly and total_tds is not None:
        q_sum = sum(float(q.get("tds_deducted") or 0.0) for q in quarterly if isinstance(q, dict))
        if abs(q_sum - float(total_tds)) > 10.0:
            findings.append(
                ReconciliationFinding(
                    rule="form16_quarterly_tds_sum",
                    status="CONFLICT",
                    field="total_tds",
                    message=f"Total TDS ({total_tds}) does not match sum of quarterly TDS ({q_sum}).",
                    sources=[{"doc_id": doc_id, "quarterly_sum": q_sum, "total_tds": total_tds}],
                )
            )
    return findings


def reconcile_client_case(
    *,
    fy: str,
    profile_pan: Optional[str] = None,
    profile_name: Optional[str] = None,
    documents: list[dict[str, Any]],
    name_similarity_threshold: float = 0.85,
) -> list[ReconciliationFinding]:
    """Run single-doc and cross-doc reconciliation across all documents in a client FY case."""
    findings: list[ReconciliationFinding] = []

    ais_tds_by_tan: dict[str, tuple[str, float]] = {}
    form16_tds_by_tan: list[tuple[str, str, float]] = []
    ais_interest: Optional[tuple[str, float]] = None
    interest_certs: list[tuple[str, float]] = []
    broker_cg: list[tuple[str, float]] = []
    cas_cg: list[tuple[str, float]] = []

    for doc in documents:
        doc_id = str(doc.get("doc_id") or "")
        doc_type = str(doc.get("doc_type") or "")
        fields = doc.get("fields") or {}

        # PAN check
        if fields.get("pan"):
            findings.extend(validate_pan(str(fields["pan"]), expected_pan=profile_pan))

        # Fuzzy name check
        doc_name = fields.get("taxpayer_name") or fields.get("employee_name") or fields.get("name")
        if profile_name and doc_name:
            ratio = SequenceMatcher(None, profile_name.strip().lower(), str(doc_name).strip().lower()).ratio()
            if ratio < name_similarity_threshold:
                findings.append(
                    ReconciliationFinding(
                        rule="taxpayer_name_match",
                        status="NEEDS_REVIEW",
                        field="taxpayer_name",
                        message=f"Name similarity ({ratio:.2f}) is below threshold ({name_similarity_threshold}).",
                        sources=[{"doc_id": doc_id, "doc_name": doc_name}, {"client_profile": profile_name}],
                    )
                )

        # Document date inside FY check
        if fields.get("document_date"):
            dt = normalize_indian_date(str(fields["document_date"]), fy=fy)
            if dt.ambiguous:
                findings.append(
                    ReconciliationFinding(
                        rule="document_date_ambiguous",
                        status="NEEDS_REVIEW",
                        field="document_date",
                        message=dt.reason or "Ambiguous document date.",
                        sources=[{"doc_id": doc_id, "raw_date": fields["document_date"]}],
                    )
                )
            elif dt.in_fy is False:
                findings.append(
                    ReconciliationFinding(
                        rule="document_date_in_fy",
                        status="CONFLICT",
                        field="document_date",
                        message=f"Document date {dt.iso_date} falls outside FY {fy}.",
                        sources=[{"doc_id": doc_id, "iso_date": dt.iso_date, "fy": fy}],
                    )
                )

        # Doc-type specific checks & cross-doc collection
        if doc_type in ("ais_json", "tis_json"):
            for entry in fields.get("tds_entries") or []:
                tan = str(entry.get("tan") or "").strip().upper()
                if tan and TAN_PATTERN.match(tan):
                    prev_doc, prev_amt = ais_tds_by_tan.get(tan, (doc_id, 0.0))
                    ais_tds_by_tan[tan] = (doc_id, round(prev_amt + float(entry.get("tds_deposited") or 0.0), 2))
            if fields.get("ais_interest_income") is not None:
                ais_interest = (doc_id, float(fields["ais_interest_income"]))

        elif doc_type in ("form16_part_a", "form16_part_b"):
            findings.extend(validate_form16_math(doc_id, fields))
            tan = str(fields.get("employer_tan") or "").strip().upper()
            if tan and fields.get("total_tds") is not None:
                form16_tds_by_tan.append((doc_id, tan, float(fields["total_tds"])))

        elif doc_type == "bank_statement":
            if (
                fields.get("opening_balance") is not None
                and fields.get("closing_balance") is not None
                and isinstance(fields.get("rows"), list)
            ):
                findings.extend(
                    validate_bank_roll_forward(
                        doc_id=doc_id,
                        opening_balance=float(fields["opening_balance"]),
                        closing_balance=float(fields["closing_balance"]),
                        rows=fields["rows"],
                    )
                )
            if fields.get("interest_credited") is not None:
                interest_certs.append((doc_id, float(fields["interest_credited"])))

        elif doc_type == "interest_certificate" and fields.get("interest_amount") is not None:
            interest_certs.append((doc_id, float(fields["interest_amount"])))

        elif doc_type == "broker_capital_gains" and fields.get("total_capital_gains") is not None:
            broker_cg.append((doc_id, float(fields["total_capital_gains"])))

        elif doc_type == "mutual_fund_cas" and fields.get("total_capital_gains") is not None:
            cas_cg.append((doc_id, float(fields["total_capital_gains"])))

    # Cross-doc 1: Form 16 TDS per TAN vs AIS TDS for that TAN
    for f16_doc_id, tan, f16_tds in form16_tds_by_tan:
        if tan in ais_tds_by_tan:
            ais_doc_id, ais_tds = ais_tds_by_tan[tan]
            if abs(f16_tds - ais_tds) > 10.0:
                findings.append(
                    ReconciliationFinding(
                        rule="form16_vs_ais_tds_by_tan",
                        status="CONFLICT",
                        field="total_tds",
                        message=f"TDS mismatch for TAN {tan}: Form 16 ({f16_tds}) vs AIS ({ais_tds}).",
                        sources=[
                            {"doc_id": f16_doc_id, "tan": tan, "tds": f16_tds},
                            {"doc_id": ais_doc_id, "tan": tan, "tds": ais_tds},
                        ],
                    )
                )

    # Cross-doc 2: Interest total vs AIS interest
    if ais_interest is not None and interest_certs:
        ais_doc_id, ais_int_val = ais_interest
        cert_sum = round(sum(val for _, val in interest_certs), 2)
        if abs(cert_sum - ais_int_val) > 50.0:
            findings.append(
                ReconciliationFinding(
                    rule="interest_vs_ais_reconciliation",
                    status="CONFLICT",
                    field="interest_income",
                    message=f"Interest mismatch: Bank/Certificates ({cert_sum}) vs AIS ({ais_int_val}).",
                    sources=[
                        {"doc_ids": [d for d, _ in interest_certs], "interest": cert_sum},
                        {"doc_id": ais_doc_id, "interest": ais_int_val},
                    ],
                )
            )

    # Cross-doc 3: Broker capital gains vs MF CAS
    if broker_cg and cas_cg:
        broker_sum = round(sum(val for _, val in broker_cg), 2)
        cas_sum = round(sum(val for _, val in cas_cg), 2)
        if abs(broker_sum - cas_sum) > 100.0:
            findings.append(
                ReconciliationFinding(
                    rule="broker_cg_vs_cas",
                    status="CONFLICT",
                    field="total_capital_gains",
                    message=f"Capital gains mismatch: Broker ({broker_sum}) vs CAS ({cas_sum}).",
                    sources=[
                        {"doc_ids": [d for d, _ in broker_cg], "capital_gains": broker_sum},
                        {"doc_ids": [d for d, _ in cas_cg], "capital_gains": cas_sum},
                    ],
                )
            )

    return findings
