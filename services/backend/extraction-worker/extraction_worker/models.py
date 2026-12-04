"""Canonical extraction record models and normalized [0..1] bbox helpers."""

from dataclasses import asdict, dataclass, field
from typing import Any, Literal, Optional


BBox = tuple[float, float, float, float]


def normalize_bbox(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    page_width: float,
    page_height: float,
) -> list[float]:
    """Convert raw point/pixel coordinates to clamped [0..1] page-relative coords."""
    if page_width <= 0 or page_height <= 0:
        raise ValueError("page_width and page_height must be positive")
    nx0 = max(0.0, min(1.0, x0 / page_width))
    ny0 = max(0.0, min(1.0, y0 / page_height))
    nx1 = max(0.0, min(1.0, x1 / page_width))
    ny1 = max(0.0, min(1.0, y1 / page_height))
    return [round(min(nx0, nx1), 6), round(min(ny0, ny1), 6), round(max(nx0, nx1), 6), round(max(ny0, ny1), 6)]


@dataclass(frozen=True)
class SourceDimensions:
    width: float
    height: float
    unit: Literal["pt", "px"]


@dataclass(frozen=True)
class SourceLocation:
    page: Optional[int]
    bbox: Optional[list[float]]
    text: Optional[str]
    page_rotation: int = 0
    source_dimensions: Optional[SourceDimensions] = None


@dataclass(frozen=True)
class ValidationEntry:
    rule: str
    status: Literal["pass", "fail", "warn", "skipped"]
    message: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"rule": self.rule, "status": self.status}
        if self.message is not None:
            out["message"] = self.message
        return out


@dataclass(frozen=True)
class CanonicalRecord:
    doc_id: str
    doc_type: str
    client_id: str
    firm_id: str
    fy: str
    ay: str
    field: str
    value: Any
    raw_value: Optional[str]
    source: SourceLocation
    method: str
    engine_version: str
    pipeline_version: str
    extraction_version: int = 1
    currency: Optional[str] = "INR"
    ocr_confidence: Optional[float] = None
    map_confidence: Optional[float] = None
    validation: list[ValidationEntry] = field(default_factory=list)
    status: Literal["VALID", "NEEDS_REVIEW", "CONFLICT", "MISSING", "APPROVED"] = "NEEDS_REVIEW"

    def to_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["validation"] = [v.to_dict() for v in self.validation]
        return payload
