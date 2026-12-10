"""Deterministic Indian financial number, date, and FY/AY normalizer."""

from dataclasses import dataclass
from datetime import date
import re
from typing import Optional

CURRENCY_PREFIX_PATTERN = re.compile(r"(?:₹|rs\.?|inr)\s*", re.IGNORECASE)
UNICODE_CURRENCY_PREFIX_PATTERN = re.compile(r"(?:\u20b9|\u00e2\u201a\u00b9|rs\.?|inr)[ \t]*", re.IGNORECASE)
PAREN_NEG_PATTERN = re.compile(r"^\(\s*([^)]+?)\s*\)$")
CR_DR_PATTERN = re.compile(r"^(.+?)\s*\b(CR|DR)\b\.?$", re.IGNORECASE)
NUMBER_BODY_PATTERN = re.compile(r"^[+-]?\d[\d,]*(?:\.\d+)?$")
FY_AY_PATTERN = re.compile(r"^(\d{4})-(\d{2})$")
SLASH_DATE_PATTERN = re.compile(r"^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$")
ISO_DATE_PATTERN = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


@dataclass(frozen=True)
class NormalizedAmount:
    value: Optional[float]
    raw_value: str
    is_valid: bool
    reason: Optional[str] = None


@dataclass(frozen=True)
class NormalizedDate:
    iso_date: Optional[str]
    raw_value: str
    ambiguous: bool = False
    in_fy: Optional[bool] = None
    reason: Optional[str] = None


def normalize_indian_amount(raw: str, *, dr_is_negative: bool = True) -> NormalizedAmount:
    """Parse Indian lakh/crore formatted numbers, (x) negatives, and CR/DR suffixes."""
    if raw is None:
        return NormalizedAmount(None, "", False, "Missing amount")

    text = str(raw).strip()
    if not text:
        return NormalizedAmount(None, text, False, "Empty amount")

    cleaned = UNICODE_CURRENCY_PREFIX_PATTERN.sub("", text).strip()
    sign = 1.0

    paren_match = PAREN_NEG_PATTERN.match(cleaned)
    if paren_match:
        sign = -1.0
        cleaned = paren_match.group(1).strip()

    cr_dr_match = CR_DR_PATTERN.match(cleaned)
    if cr_dr_match:
        cleaned = cr_dr_match.group(1).strip()
        suffix = cr_dr_match.group(2).upper()
        if suffix == "DR" and dr_is_negative:
            sign = -1.0
        elif suffix == "CR" and not dr_is_negative:
            sign = -1.0

    cleaned = cleaned.replace(" ", "")
    if not NUMBER_BODY_PATTERN.match(cleaned):
        return NormalizedAmount(None, text, False, f"Unrecognized amount format: {text}")

    numeric_str = cleaned.replace(",", "")
    try:
        val = float(numeric_str)
    except ValueError:
        return NormalizedAmount(None, text, False, f"Invalid float: {text}")

    if val < 0 and sign < 0:
        # Avoid double-negation on malformed "-(100)"
        return NormalizedAmount(None, text, False, f"Conflicting negative markers: {text}")

    result = round(sign * val, 2) if sign < 0 else round(val, 2)
    return NormalizedAmount(result, text, True)


def fy_to_ay(fy: str) -> str:
    """Convert FY '2025-26' -> AY '2026-27'."""
    match = FY_AY_PATTERN.match(fy.strip())
    if not match:
        raise ValueError(f"Invalid FY format: {fy}")
    start_year = int(match.group(1))
    end_short = int(match.group(2))
    if (start_year + 1) % 100 != end_short:
        raise ValueError(f"Inconsistent FY range: {fy}")
    ay_start = start_year + 1
    ay_end = (ay_start + 1) % 100
    return f"{ay_start}-{ay_end:02d}"


def fy_bounds(fy: str) -> tuple[date, date]:
    """Return inclusive Indian financial year bounds (Apr 1 .. Mar 31)."""
    match = FY_AY_PATTERN.match(fy.strip())
    if not match:
        raise ValueError(f"Invalid FY format: {fy}")
    start_year = int(match.group(1))
    return date(start_year, 4, 1), date(start_year + 1, 3, 31)


def normalize_indian_date(
    raw: str,
    *,
    fy: Optional[str] = None,
    prefer_day_first: Optional[bool] = None,
) -> NormalizedDate:
    """Parse ISO or dd/mm/yyyy vs mm/dd/yyyy dates without silent guessing on ambiguity."""
    text = str(raw or "").strip()
    if not text:
        return NormalizedDate(None, text, ambiguous=False, reason="Empty date")

    iso_match = ISO_DATE_PATTERN.match(text)
    if iso_match:
        try:
            parsed = date(int(iso_match.group(1)), int(iso_match.group(2)), int(iso_match.group(3)))
        except ValueError:
            return NormalizedDate(None, text, ambiguous=False, reason="Invalid calendar date")
        return _check_fy(parsed, text, fy)

    slash_match = SLASH_DATE_PATTERN.match(text)
    if not slash_match:
        return NormalizedDate(None, text, ambiguous=False, reason="Unrecognized date format")

    first, second, year = int(slash_match.group(1)), int(slash_match.group(2)), int(slash_match.group(3))

    dmy_valid: Optional[date] = None
    mdy_valid: Optional[date] = None
    try:
        dmy_valid = date(year, second, first)
    except ValueError:
        pass
    try:
        mdy_valid = date(year, first, second)
    except ValueError:
        pass

    if dmy_valid and not mdy_valid:
        return _check_fy(dmy_valid, text, fy)
    if mdy_valid and not dmy_valid:
        return _check_fy(mdy_valid, text, fy)
    if not dmy_valid and not mdy_valid:
        return NormalizedDate(None, text, ambiguous=False, reason="Invalid calendar date")

    # Both dd/mm and mm/dd are valid (e.g. 05/04/2025)
    assert dmy_valid is not None and mdy_valid is not None
    if dmy_valid == mdy_valid:
        return _check_fy(dmy_valid, text, fy)

    if prefer_day_first is True:
        return _check_fy(dmy_valid, text, fy)
    if prefer_day_first is False:
        return _check_fy(mdy_valid, text, fy)

    # Disambiguate using FY bounds if exactly one interpretation falls inside the FY
    if fy:
        start, end = fy_bounds(fy)
        dmy_in = start <= dmy_valid <= end
        mdy_in = start <= mdy_valid <= end
        if dmy_in and not mdy_in:
            return _check_fy(dmy_valid, text, fy)
        if mdy_in and not dmy_in:
            return _check_fy(mdy_valid, text, fy)

    return NormalizedDate(
        iso_date=None,
        raw_value=text,
        ambiguous=True,
        reason="Ambiguous dd/mm vs mm/dd date; requires period context or human review.",
    )


def _check_fy(parsed: date, raw: str, fy: Optional[str]) -> NormalizedDate:
    in_fy: Optional[bool] = None
    if fy:
        start, end = fy_bounds(fy)
        in_fy = start <= parsed <= end
    return NormalizedDate(iso_date=parsed.isoformat(), raw_value=raw, ambiguous=False, in_fy=in_fy)
