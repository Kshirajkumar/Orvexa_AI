"""Adversarial and unit tests for the Phase 2 intake security gate."""

import io
from pathlib import Path
import tempfile
import unittest
import zipfile

from extraction_worker.security_gate import (
    ScanResult,
    SecurityGateError,
    detect_mime_from_bytes,
    run_security_gate,
    scan_with_clamav,
)


class SecurityGateTests(unittest.TestCase):
    def _write_temp(self, data: bytes, suffix: str = ".bin") -> Path:
        handle = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
        handle.write(data)
        handle.close()
        self.addCleanup(lambda: Path(handle.name).unlink(missing_ok=True))
        return Path(handle.name)

    def test_detects_mime_from_magic_bytes_ignoring_extension(self) -> None:
        pdf_path = self._write_temp(b"%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n", suffix=".jpg")
        mime, _ = run_security_gate(pdf_path)
        self.assertEqual(mime, "application/pdf")

    def test_rejects_disguised_executable_renamed_to_pdf(self) -> None:
        exe_path = self._write_temp(b"MZ\x90\x00\x03\x00\x00\x00", suffix=".pdf")
        with self.assertRaises(SecurityGateError) as ctx:
            run_security_gate(exe_path)
        self.assertEqual(ctx.exception.code, "UNSUPPORTED_BINARY")

    def test_rejects_zip_path_traversal(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("../../etc/passwd", "root:x:0:0")
        zip_path = self._write_temp(buf.getvalue(), suffix=".zip")
        with self.assertRaises(SecurityGateError) as ctx:
            run_security_gate(zip_path)
        self.assertEqual(ctx.exception.code, "ZIP_PATH_TRAVERSAL")

    def test_rejects_nested_archives_and_vba_macros(self) -> None:
        nested_buf = io.BytesIO()
        with zipfile.ZipFile(nested_buf, "w") as zf:
            zf.writestr("inner.zip", b"PK\x03\x04")
        with self.assertRaises(SecurityGateError) as ctx:
            run_security_gate(self._write_temp(nested_buf.getvalue(), suffix=".zip"))
        self.assertEqual(ctx.exception.code, "NESTED_ARCHIVE")

        xlsx_buf = io.BytesIO()
        with zipfile.ZipFile(xlsx_buf, "w") as zf:
            zf.writestr("xl/workbook.xml", "<workbook/>")
            zf.writestr("xl/vbaProject.bin", "macro-payload")
        with self.assertRaises(SecurityGateError) as ctx:
            run_security_gate(self._write_temp(xlsx_buf.getvalue(), suffix=".xlsx"))
        self.assertEqual(ctx.exception.code, "MACRO_FORBIDDEN")

    def test_rejects_pdf_exceeding_page_cap(self) -> None:
        pages = b"\n".join(b"/Type /Page" for _ in range(120))
        pdf_path = self._write_temp(b"%PDF-1.7\n" + pages, suffix=".pdf")
        with self.assertRaises(SecurityGateError) as ctx:
            run_security_gate(pdf_path, max_pdf_pages=100)
        self.assertEqual(ctx.exception.code, "PDF_PAGE_LIMIT_EXCEEDED")

    def test_malware_scanner_fails_closed_and_quarantines(self) -> None:
        path = self._write_temp(b'{"ais": true}', suffix=".json")
        with self.assertRaises(SecurityGateError) as err_ctx:
            run_security_gate(path, scanner=lambda _: ScanResult(clean=False, error="clamd down"))
        self.assertEqual(err_ctx.exception.code, "SCANNER_ERROR")

        with self.assertRaises(SecurityGateError) as mal_ctx:
            run_security_gate(path, scanner=lambda _: ScanResult(clean=False, signature="Eicar-Test-Signature"))
        self.assertEqual(mal_ctx.exception.code, "MALWARE_DETECTED")

    def test_detects_json_and_csv(self) -> None:
        self.assertEqual(detect_mime_from_bytes(b'{"a": 1}'), "application/json")
        self.assertEqual(detect_mime_from_bytes(b"date,amount\n2025-04-01,100\n"), "text/csv")

    def test_clamav_adapter_maps_clean_malware_and_scanner_failures(self) -> None:
        class Completed:
            def __init__(self, returncode: int, stdout: bytes = b"", stderr: bytes = b"") -> None:
                self.returncode = returncode
                self.stdout = stdout
                self.stderr = stderr

        import unittest.mock as mock
        with mock.patch("extraction_worker.security_gate.subprocess.run", return_value=Completed(0)):
            self.assertTrue(scan_with_clamav(b"safe", "clamscan").clean)
        with mock.patch("extraction_worker.security_gate.subprocess.run", return_value=Completed(1, b"Eicar-Test-Signature")):
            result = scan_with_clamav(b"bad", "clamscan")
            self.assertFalse(result.clean)
            self.assertEqual(result.signature, "Eicar-Test-Signature")
        with mock.patch("extraction_worker.security_gate.subprocess.run", return_value=Completed(2, stderr=b"database unavailable")):
            result = scan_with_clamav(b"unknown", "clamscan")
            self.assertFalse(result.clean)
            self.assertIn("database unavailable", result.error)


if __name__ == "__main__":
    unittest.main()
