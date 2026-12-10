"""JSON file-in/file-out entrypoint for client/FY reconciliation."""

import argparse
import json
from pathlib import Path
import sys
from typing import Any

from .core_bridge import reconcile_client_case


def run_reconciliation(input_path: Path) -> dict[str, Any]:
    payload = json.loads(input_path.read_text(encoding="utf-8"))
    findings = reconcile_client_case(
        fy=str(payload.get("fy") or ""),
        profile_pan=payload.get("profile_pan"),
        profile_name=payload.get("profile_name"),
        documents=payload.get("documents") or [],
    )
    return {
        "fy": payload.get("fy"),
        "finding_count": len(findings),
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="ORVEXA client/FY reconciliation worker")
    parser.add_argument("--input", required=True, type=Path)
    args = parser.parse_args()
    result = run_reconciliation(args.input)
    json.dump(result, fp=sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
