"""Structured logging with mandatory DPDP PII redaction."""

import logging
import re
from typing import Any

PAN_PATTERN = re.compile(r"\b[A-Z]{5}[0-9]{4}[A-Z]\b")
AADHAAR_PATTERN = re.compile(r"\b[0-9]{4}[\s-]?[0-9]{4}[\s-]?[0-9]{4}\b")
ACCOUNT_NUM_PATTERN = re.compile(r"\b[0-9]{9,18}\b")

SENSITIVE_KEYS = frozenset({
    "pan",
    "aadhaar",
    "account_number",
    "bank_account",
    "gross_salary",
    "salary",
    "tds",
    "total_income",
    "taxable_income",
    "amount",
    "password",
    "secret",
    "token",
})


def redact_text(text: str) -> str:
    """Mask PAN, Aadhaar, and long numeric account identifiers in log strings."""
    masked = PAN_PATTERN.sub("[redacted-pan]", text)
    masked = AADHAAR_PATTERN.sub("[redacted-aadhaar]", masked)
    masked = ACCOUNT_NUM_PATTERN.sub("[redacted-num]", masked)
    return masked


def redact_mapping(payload: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of payload with sensitive keys and inline PII masked."""
    sanitized: dict[str, Any] = {}
    for key, value in payload.items():
        lowered = key.lower()
        if any(sensitive in lowered for sensitive in SENSITIVE_KEYS):
            sanitized[key] = "[redacted]"
        elif isinstance(value, str):
            sanitized[key] = redact_text(value)
        elif isinstance(value, dict):
            sanitized[key] = redact_mapping(value)
        else:
            sanitized[key] = value
    return sanitized


class PIIRedactingFilter(logging.Filter):
    """Logging filter that strips PII from log messages and args."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_text(record.msg)
        if record.args:
            if isinstance(record.args, dict):
                record.args = redact_mapping(record.args)
            elif isinstance(record.args, tuple):
                record.args = tuple(
                    redact_text(arg) if isinstance(arg, str) else arg
                    for arg in record.args
                )
        return True


def get_logger(name: str) -> logging.Logger:
    """Return a logger configured with PIIRedactingFilter."""
    logger = logging.getLogger(name)
    if not any(isinstance(f, PIIRedactingFilter) for f in logger.filters):
        logger.addFilter(PIIRedactingFilter())
    return logger
