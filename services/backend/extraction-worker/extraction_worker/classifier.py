"""Rule-based document classifier and garbled text-layer detector."""

from dataclasses import dataclass, field
import json
import re
from typing import Optional

CID_GLYPH_PATTERN = re.compile(r"\(cid:\d+\)")
AADHAAR_DOC_KEYWORDS = (
    "unique identification authority of india",
    "uidai",
    "mera aadhaar",
    "government of india aadhaar",
)


@dataclass(frozen=True)
class ClassificationResult:
    doc_type: str
    confidence: float
    route_tier: str  # tier0_structured | tier1_digital_pdf | tier2_ocr | tier3_llm
    needs_review: bool = False
    is_aadhaar_card: bool = False
    text_garbled: bool = False
    reasons: list[str] = field(default_factory=list)


def is_garbled_text(text: str) -> bool:
    """Detect broken PDF font encodings (cid tokens, replacement chars, control noise)."""
    if not text or not text.strip():
        return False
    cid_hits = len(CID_GLYPH_PATTERN.findall(text))
    if cid_hits >= 3:
        return True
    total = len(text)
    bad_chars = sum(
        1 for ch in text
        if ch == "\ufffd" or (ord(ch) < 32 and ch not in "\n\r\t")
    )
    return (bad_chars / total) > 0.05


def _detect_aadhaar_card(lowered_text: str, lowered_name: str) -> bool:
    if _has_word(lowered_name, "aadhaar") or _has_word(lowered_name, "aadhar"):
        return True
    return any(kw in lowered_text for kw in AADHAAR_DOC_KEYWORDS)


def _has_word(text: str, word: str) -> bool:
    return re.search(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])", text) is not None


def classify_document(
    *,
    mime: str,
    data: bytes,
    filename: str = "",
    text_sample: str = "",
    declared_doc_type: Optional[str] = None,
) -> ClassificationResult:
    """Classify a document deterministically using MIME, structure, and keywords."""
    lowered_name = filename.lower()
    garbled = is_garbled_text(text_sample)
    lowered_text = "" if garbled else text_sample.lower()

    if _detect_aadhaar_card(lowered_text, lowered_name):
        return ClassificationResult(
            doc_type="general",
            confidence=0.95,
            route_tier="quarantine_aadhaar",
            needs_review=True,
            is_aadhaar_card=True,
            text_garbled=garbled,
            reasons=["Aadhaar card detected; blocked per UIDAI/DPDP intake policy."],
        )

    # Tier 0: JSON (AIS / TIS)
    if mime == "application/json":
        try:
            parsed = json.loads(data.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return ClassificationResult(
                doc_type="general",
                confidence=0.1,
                route_tier="tier3_llm",
                needs_review=True,
                reasons=["Invalid JSON syntax."],
            )
        keys_str = json.dumps(list(parsed.keys()) if isinstance(parsed, dict) else []).lower()
        if _has_word(lowered_name, "tis") or "taxpayerinformationsummary" in keys_str:
            doc_type, conf = "tis_json", 0.98
        elif _has_word(lowered_name, "ais") or any(
            _has_word(keys_str, k) or k in keys_str for k in ("ais", "tdstcsdetails", "sft", "partb")
        ):
            doc_type, conf = "ais_json", 0.98
        else:
            doc_type, conf = "general", 0.6
        return _finalize(doc_type, conf, "tier0_structured", declared_doc_type, garbled, ["JSON structure matched."])

    # Tier 0: Excel / CSV
    if mime in (
        "text/csv",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ):
        hint_text = f"{lowered_name} {lowered_text}"
        if any(_has_word(hint_text, k) for k in ("capital gain", "stcg", "ltcg", "zerodha", "groww", "broker", "pnl")):
            doc_type, conf = "broker_capital_gains", 0.9
        elif any(_has_word(hint_text, k) for k in ("bank", "opening balance", "closing balance", "ifsc", "debit", "credit")):
            doc_type, conf = "bank_statement", 0.9
        else:
            doc_type, conf = "general", 0.5
        return _finalize(doc_type, conf, "tier0_structured", declared_doc_type, garbled, ["Tabular MIME matched."])

    # Tier 0 Document: DOCX / TXT
    if mime in (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "text/plain",
    ):
        if "notice" in lowered_text or "section 143" in lowered_text or "section 148" in lowered_text:
            doc_type, conf = "notice", 0.82
        else:
            doc_type, conf = (declared_doc_type or "general"), 0.5
        return _finalize(doc_type, conf, "tier0_document", declared_doc_type, garbled, ["Document text MIME matched."])

    # Tier 2: Images (always OCR)
    if mime.startswith("image/"):
        if _has_word(lowered_name, "salary") or _has_word(lowered_name, "payslip"):
            doc_type, conf = "salary_slip", 0.7
        elif _has_word(lowered_name, "rent"):
            doc_type, conf = "rent_receipt", 0.7
        elif _has_word(lowered_name, "form16") or _has_word(lowered_name, "form_16"):
            doc_type, conf = "form16_part_b", 0.7
        else:
            doc_type, conf = "general", 0.35
        return _finalize(doc_type, conf, "tier2_ocr", declared_doc_type, garbled, ["Image input routed to OCR."])

    # Tier 1 vs Tier 2: PDF
    if mime == "application/pdf":
        if garbled or not lowered_text.strip():
            reason = "Garbled PDF text layer; routing to OCR." if garbled else "No text layer; routing to OCR."
            return _finalize(
                declared_doc_type or "general",
                0.4,
                "tier2_ocr",
                declared_doc_type,
                garbled,
                [reason],
                force_review=True,
            )

        if _has_word(lowered_text, "form no. 16") or _has_word(lowered_text, "form 16") or "certificate under section 203" in lowered_text:
            doc_type = "form16_part_a" if _has_word(lowered_text, "part a") and not _has_word(lowered_text, "part b") else "form16_part_b"
            return _finalize(doc_type, 0.95, "tier1_digital_pdf", declared_doc_type, garbled, ["Form 16 keywords matched."])
        if "consolidated account statement" in lowered_text or _has_word(lowered_text, "cams") or _has_word(lowered_text, "kfintech"):
            return _finalize("mutual_fund_cas", 0.93, "tier1_digital_pdf", declared_doc_type, garbled, ["MF CAS keywords matched."])
        if any(k in lowered_text for k in ("opening balance", "closing balance", "statement of account")):
            return _finalize("bank_statement", 0.9, "tier1_digital_pdf", declared_doc_type, garbled, ["Bank statement keywords matched."])
        if any(k in lowered_text for k in ("salary slip", "payslip", "net pay", "basic salary")):
            return _finalize("salary_slip", 0.88, "tier1_digital_pdf", declared_doc_type, garbled, ["Salary slip keywords matched."])
        if any(k in lowered_text for k in ("capital gains", "short term capital", "long term capital")):
            return _finalize("broker_capital_gains", 0.88, "tier1_digital_pdf", declared_doc_type, garbled, ["Capital gains keywords matched."])
        if "interest certificate" in lowered_text:
            return _finalize("interest_certificate", 0.88, "tier1_digital_pdf", declared_doc_type, garbled, ["Interest certificate keywords matched."])
        if "itr-1" in lowered_text or "sahaj" in lowered_text:
            return _finalize("itr1", 0.92, "tier1_digital_pdf", declared_doc_type, garbled, ["ITR-1 keywords matched."])
        if "itr-2" in lowered_text:
            return _finalize("itr2", 0.92, "tier1_digital_pdf", declared_doc_type, garbled, ["ITR-2 keywords matched."])

        return _finalize("general", 0.4, "tier1_digital_pdf", declared_doc_type, garbled, ["Digital PDF with unrecognized layout."], force_review=True)

    return _finalize("general", 0.2, "tier3_llm", declared_doc_type, garbled, ["Unsupported or unknown MIME."], force_review=True)


def _finalize(
    doc_type: str,
    confidence: float,
    route_tier: str,
    declared_doc_type: Optional[str],
    garbled: bool,
    reasons: list[str],
    force_review: bool = False,
) -> ClassificationResult:
    needs_review = force_review or confidence < 0.7
    out_reasons = list(reasons)
    if (
        declared_doc_type
        and declared_doc_type != "general"
        and doc_type != "general"
        and declared_doc_type != doc_type
        and confidence >= 0.8
    ):
        needs_review = True
        out_reasons.append(f"Possible mismatch: declared={declared_doc_type}, detected={doc_type}.")
    return ClassificationResult(
        doc_type=doc_type,
        confidence=confidence,
        route_tier=route_tier,
        needs_review=needs_review,
        text_garbled=garbled,
        reasons=out_reasons,
    )
