"""Intake security gate for the isolated extraction worker.

Performs magic-byte MIME identification (ignoring file extensions), zip-bomb /
path-traversal / encrypted-archive checks, Office macro detection, PDF page-count
limits, and optional ClamAV malware scanning via an injectable scanner seam.
"""

from dataclasses import dataclass
import io
import subprocess
from pathlib import Path, PurePosixPath
import re
from typing import Callable, Optional
import zipfile

MAX_FILE_BYTES = 20 * 1024 * 1024  # 20 MiB
MAX_ZIP_UNCOMPRESSED_BYTES = 50 * 1024 * 1024  # 50 MiB
MAX_ZIP_FILES = 20
MAX_PDF_PAGES = 100
PDF_PAGE_OBJECT_PATTERN = re.compile(rb"/Type\s*/Page\b(?!s)")


class SecurityGateError(Exception):
    """Raised when an input file fails intake security checks and must be quarantined."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class ScanResult:
    clean: bool
    signature: Optional[str] = None
    error: Optional[str] = None


ScannerFn = Callable[[bytes], ScanResult]


def scan_with_clamav(data: bytes, executable: str) -> ScanResult:
    """Scan bytes through a local clamscan binary without invoking a shell."""
    try:
        result = subprocess.run(
            [executable, "--no-summary", "--stdin"],
            input=data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return ScanResult(clean=False, error=f"ClamAV scan unavailable: {exc}")
    if result.returncode == 0:
        return ScanResult(clean=True)
    if result.returncode == 1:
        signature = result.stdout.decode("utf-8", errors="replace").strip() or "unknown threat"
        return ScanResult(clean=False, signature=signature)
    detail = result.stderr.decode("utf-8", errors="replace").strip() or "unknown scanner error"
    return ScanResult(clean=False, error=detail)


def detect_mime_from_bytes(data: bytes) -> str:
    """Identify MIME type strictly from magic bytes / content, never from extension."""
    if not data:
        raise SecurityGateError("EMPTY_FILE", "Uploaded file is empty.")

    if data.startswith(b"%PDF-"):
        return "application/pdf"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "application/vnd.ms-excel"

    # ZIP-based containers (XLSX, DOCX, or plain ZIP)
    if data.startswith((b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                names = set(zf.namelist())
                if "xl/workbook.xml" in names:
                    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                if "word/document.xml" in names and "[Content_Types].xml" in names:
                    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                return "application/zip"
        except zipfile.BadZipFile as exc:
            raise SecurityGateError("CORRUPT_ARCHIVE", "File has ZIP magic bytes but is not a valid archive.") from exc

    # Reject NUL bytes in text formats (disguised binary/executable)
    if b"\x00" in data:
        raise SecurityGateError("UNSUPPORTED_BINARY", "Unsupported or disguised binary file.")

    try:
        text = data.decode("utf-8-sig").lstrip()
    except UnicodeDecodeError:
        try:
            text = data.decode("latin-1").lstrip()
        except UnicodeDecodeError as exc:
            raise SecurityGateError("UNSUPPORTED_TEXT_ENCODING", "Could not decode text file.") from exc

    if text.startswith(("{", "[")):
        return "application/json"
    if "," in text or ";" in text or "\t" in text or "\n" in text:
        return "text/csv"
    return "text/plain"


def validate_zip_archive(data: bytes) -> None:
    """Enforce zip-bomb, path-traversal, nested-archive, and encrypted-entry limits."""
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise SecurityGateError("CORRUPT_ARCHIVE", "Archive is corrupt or truncated.") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_FILES:
            raise SecurityGateError("ZIP_TOO_MANY_FILES", f"Archive exceeds max file count ({MAX_ZIP_FILES}).")

        total_uncompressed = 0
        for info in infos:
            if info.flag_bits & 0x1:
                raise SecurityGateError("ENCRYPTED_ARCHIVE", "Password-protected archives are not permitted.")

            posix = PurePosixPath(info.filename.replace("\\", "/"))
            if posix.is_absolute() or ".." in posix.parts:
                raise SecurityGateError("ZIP_PATH_TRAVERSAL", f"Unsafe archive path: {info.filename}")

            if info.filename.lower().endswith((".zip", ".tar", ".gz", ".rar", ".7z")):
                raise SecurityGateError("NESTED_ARCHIVE", "Nested archives are not permitted.")

            total_uncompressed += max(0, info.file_size)
            if total_uncompressed > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise SecurityGateError(
                    "ZIP_BOMB",
                    f"Archive uncompressed size exceeds {MAX_ZIP_UNCOMPRESSED_BYTES // (1024 * 1024)} MiB limit.",
                )

            # Verify actual decompressed byte count matches header (catches spoofed ZIP headers)
            actual_read = 0
            with zf.open(info, "r") as member:
                while chunk := member.read(65536):
                    actual_read += len(chunk)
                    if actual_read > MAX_ZIP_UNCOMPRESSED_BYTES or (total_uncompressed - info.file_size + actual_read) > MAX_ZIP_UNCOMPRESSED_BYTES:
                        raise SecurityGateError("ZIP_BOMB", "Archive decompressed stream exceeds size limit.")


def check_office_macros(data: bytes) -> None:
    """Reject Office OpenXML documents containing VBA macros."""
    if b"vbaProject.bin" in data:
        raise SecurityGateError("MACRO_FORBIDDEN", "Office files containing VBA macros are not permitted.")


def estimate_pdf_page_count(data: bytes) -> int:
    """Fast structural estimate of PDF page count before invoking heavy parsers."""
    count = len(PDF_PAGE_OBJECT_PATTERN.findall(data))
    return max(1, count)


def run_security_gate(
    file_path: Path,
    *,
    scanner: Optional[ScannerFn] = None,
    require_scanner: bool = False,
    max_pdf_pages: int = MAX_PDF_PAGES,
) -> tuple[str, bytes]:
    """Validate file size, malware scan, MIME type, archive safety, and page caps."""
    if not file_path.is_file():
        raise SecurityGateError("FILE_NOT_FOUND", "Input file does not exist.")

    size = file_path.stat().st_size
    if size == 0:
        raise SecurityGateError("EMPTY_FILE", "Uploaded file is empty.")
    if size > MAX_FILE_BYTES:
        raise SecurityGateError("FILE_TOO_LARGE", f"File exceeds {MAX_FILE_BYTES // (1024 * 1024)} MiB limit.")

    data = file_path.read_bytes()

    if require_scanner and scanner is None:
        raise SecurityGateError("SCANNER_UNAVAILABLE", "Malware scanner is required but unavailable.")

    if scanner is not None:
        scan = scanner(data)
        if scan.error:
            raise SecurityGateError("SCANNER_ERROR", f"Malware scan failed closed: {scan.error}")
        if not scan.clean:
            raise SecurityGateError("MALWARE_DETECTED", f"File quarantined ({scan.signature or 'unknown threat'}).")

    mime = detect_mime_from_bytes(data)

    if mime in (
        "application/zip",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ):
        validate_zip_archive(data)
        if mime != "application/zip":
            check_office_macros(data)

    if mime == "application/pdf":
        pages = estimate_pdf_page_count(data)
        if pages > max_pdf_pages:
            raise SecurityGateError(
                "PDF_PAGE_LIMIT_EXCEEDED",
                f"PDF has ~{pages} pages, exceeding the {max_pdf_pages}-page cap.",
            )

    return mime, data
