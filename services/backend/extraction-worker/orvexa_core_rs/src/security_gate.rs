use once_cell::sync::Lazy;
use regex::bytes::Regex as BytesRegex;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use zip::ZipArchive;

pub const MAX_FILE_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_ZIP_UNCOMPRESSED_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_ZIP_FILES: usize = 20;
pub const MAX_PDF_PAGES: usize = 100;

static PDF_PAGE_OBJECT_RE: Lazy<BytesRegex> =
    Lazy::new(|| BytesRegex::new(r"/Type\s*/Page\b").expect("valid pdf page regex"));

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecurityGateError {
    pub code: String,
    pub message: String,
}

impl SecurityGateError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanResult {
    pub clean: bool,
    pub signature: Option<String>,
    pub error: Option<String>,
}

pub fn scan_with_clamav(data: &[u8], executable: &str) -> ScanResult {
    use std::io::Write;
    use std::process::Stdio;

    let mut child = match Command::new(executable)
        .args(["--no-summary", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return ScanResult {
                clean: false,
                signature: None,
                error: Some(format!("ClamAV scan unavailable: {e}")),
            };
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        if let Err(e) = stdin.write_all(data) {
            return ScanResult {
                clean: false,
                signature: None,
                error: Some(format!("ClamAV stdin write failed: {e}")),
            };
        }
    }

    match child.wait_with_output() {
        Ok(out) => {
            let code = out.status.code().unwrap_or(-1);
            if code == 0 {
                ScanResult {
                    clean: true,
                    signature: None,
                    error: None,
                }
            } else if code == 1 {
                let sig = String::from_utf8_lossy(&out.stdout).trim().to_string();
                ScanResult {
                    clean: false,
                    signature: Some(if sig.is_empty() {
                        "unknown threat".to_string()
                    } else {
                        sig
                    }),
                    error: None,
                }
            } else {
                let detail = String::from_utf8_lossy(&out.stderr).trim().to_string();
                ScanResult {
                    clean: false,
                    signature: None,
                    error: Some(if detail.is_empty() {
                        "unknown scanner error".to_string()
                    } else {
                        detail
                    }),
                }
            }
        }
        Err(e) => ScanResult {
            clean: false,
            signature: None,
            error: Some(format!("ClamAV scan unavailable: {e}")),
        },
    }
}

pub fn detect_mime_from_bytes(data: &[u8]) -> Result<String, SecurityGateError> {
    if data.is_empty() {
        return Err(SecurityGateError::new("EMPTY_FILE", "Uploaded file is empty."));
    }
    if data.starts_with(b"%PDF-") {
        return Ok("application/pdf".to_string());
    }
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok("image/png".to_string());
    }
    if data.starts_with(b"\xff\xd8\xff") {
        return Ok("image/jpeg".to_string());
    }
    if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Ok("image/webp".to_string());
    }
    if data.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") {
        return Ok("application/vnd.ms-excel".to_string());
    }
    if data.starts_with(b"PK\x03\x04")
        || data.starts_with(b"PK\x05\x06")
        || data.starts_with(b"PK\x07\x08")
    {
        let reader = Cursor::new(data);
        let mut archive = ZipArchive::new(reader).map_err(|_| {
            SecurityGateError::new(
                "CORRUPT_ARCHIVE",
                "File has ZIP magic bytes but is not a valid archive.",
            )
        })?;
        let mut has_workbook = false;
        let mut has_word_doc = false;
        let mut has_content_types = false;
        for i in 0..archive.len() {
            if let Ok(file) = archive.by_index_raw(i) {
                let name = file.name();
                if name == "xl/workbook.xml" {
                    has_workbook = true;
                } else if name == "word/document.xml" {
                    has_word_doc = true;
                } else if name == "[Content_Types].xml" {
                    has_content_types = true;
                }
            }
        }
        if has_workbook {
            return Ok(
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".to_string(),
            );
        }
        if has_word_doc && has_content_types {
            return Ok(
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    .to_string(),
            );
        }
        return Ok("application/zip".to_string());
    }

    if data.contains(&0) {
        return Err(SecurityGateError::new(
            "UNSUPPORTED_BINARY",
            "Unsupported or disguised binary file.",
        ));
    }

    let text = decode_text_strict(data)?;
    let trimmed = text.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        return Ok("application/json".to_string());
    }
    if trimmed.contains(',') || trimmed.contains(';') || trimmed.contains('\t') || trimmed.contains('\n') {
        return Ok("text/csv".to_string());
    }
    Ok("text/plain".to_string())
}

fn decode_text_strict(data: &[u8]) -> Result<String, SecurityGateError> {
    let slice = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
    if let Ok(s) = std::str::from_utf8(slice) {
        return Ok(s.to_string());
    }
    let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(slice);
    Ok(cow.into_owned())
}

pub fn validate_zip_archive(data: &[u8]) -> Result<(), SecurityGateError> {
    let reader = Cursor::new(data);
    let mut archive = ZipArchive::new(reader)
        .map_err(|_| SecurityGateError::new("CORRUPT_ARCHIVE", "Archive is corrupt or truncated."))?;

    if archive.len() > MAX_ZIP_FILES {
        return Err(SecurityGateError::new(
            "ZIP_TOO_MANY_FILES",
            format!("Archive exceeds max file count ({MAX_ZIP_FILES})."),
        ));
    }

    let mut total_uncompressed: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = match archive.by_index(i) {
            Ok(f) => f,
            Err(zip::result::ZipError::UnsupportedArchive(_)) => {
                return Err(SecurityGateError::new(
                    "ENCRYPTED_ARCHIVE",
                    "Password-protected archives are not permitted.",
                ));
            }
            Err(_) => {
                return Err(SecurityGateError::new(
                    "CORRUPT_ARCHIVE",
                    "Archive entry is corrupt or encrypted.",
                ));
            }
        };

        if entry.encrypted() {
            return Err(SecurityGateError::new(
                "ENCRYPTED_ARCHIVE",
                "Password-protected archives are not permitted.",
            ));
        }

        let raw_name = entry.name().replace('\\', "/");
        if raw_name.starts_with('/')
            || PathBuf::from(&raw_name)
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
        {
            return Err(SecurityGateError::new(
                "ZIP_PATH_TRAVERSAL",
                format!("Unsafe archive path: {}", entry.name()),
            ));
        }

        let lower = raw_name.to_lowercase();
        if [".zip", ".tar", ".gz", ".rar", ".7z"]
            .iter()
            .any(|ext| lower.ends_with(ext))
        {
            return Err(SecurityGateError::new(
                "NESTED_ARCHIVE",
                "Nested archives are not permitted.",
            ));
        }

        let header_size = entry.size();
        if total_uncompressed.saturating_add(header_size) > MAX_ZIP_UNCOMPRESSED_BYTES {
            return Err(SecurityGateError::new(
                "ZIP_BOMB",
                format!(
                    "Archive uncompressed size exceeds {} MiB limit.",
                    MAX_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024)
                ),
            ));
        }

        let mut buf = [0u8; 65536];
        let mut actual_read: u64 = 0;
        loop {
            let n = entry.read(&mut buf).map_err(|_| {
                SecurityGateError::new("CORRUPT_ARCHIVE", "Failed reading archive entry stream.")
            })?;
            if n == 0 {
                break;
            }
            actual_read += n as u64;
            if total_uncompressed.saturating_add(actual_read) > MAX_ZIP_UNCOMPRESSED_BYTES {
                return Err(SecurityGateError::new(
                    "ZIP_BOMB",
                    "Archive decompressed stream exceeds size limit.",
                ));
            }
        }
        total_uncompressed = total_uncompressed.saturating_add(actual_read);
    }
    Ok(())
}

pub fn check_office_macros(data: &[u8]) -> Result<(), SecurityGateError> {
    if data.windows(b"vbaProject.bin".len()).any(|w| w == b"vbaProject.bin") {
        return Err(SecurityGateError::new(
            "MACRO_FORBIDDEN",
            "Office files containing VBA macros are not permitted.",
        ));
    }
    Ok(())
}

pub fn estimate_pdf_page_count(data: &[u8]) -> usize {
    let mut count = 0usize;
    for m in PDF_PAGE_OBJECT_RE.find_iter(data) {
        let after = data.get(m.end()).copied();
        if after != Some(b's') {
            count += 1;
        }
    }
    count.max(1)
}

pub fn run_security_gate(
    file_path: &Path,
    clamav_bin: Option<&str>,
    require_scanner: bool,
    max_pdf_pages: usize,
) -> Result<(String, Vec<u8>), SecurityGateError> {
    if !file_path.is_file() {
        return Err(SecurityGateError::new(
            "FILE_NOT_FOUND",
            "Input file does not exist.",
        ));
    }
    let meta = std::fs::metadata(file_path)
        .map_err(|e| SecurityGateError::new("FILE_READ_ERROR", e.to_string()))?;
    let size = meta.len() as usize;
    if size == 0 {
        return Err(SecurityGateError::new("EMPTY_FILE", "Uploaded file is empty."));
    }
    if size > MAX_FILE_BYTES {
        return Err(SecurityGateError::new(
            "FILE_TOO_LARGE",
            format!("File exceeds {} MiB limit.", MAX_FILE_BYTES / (1024 * 1024)),
        ));
    }
    let data = std::fs::read(file_path)
        .map_err(|e| SecurityGateError::new("FILE_READ_ERROR", e.to_string()))?;

    if require_scanner && clamav_bin.map(|s| s.trim().is_empty()).unwrap_or(true) {
        return Err(SecurityGateError::new(
            "SCANNER_UNAVAILABLE",
            "Malware scanner is required but unavailable.",
        ));
    }
    if let Some(bin) = clamav_bin.filter(|s| !s.trim().is_empty()) {
        let scan = scan_with_clamav(&data, bin);
        if let Some(err) = scan.error {
            return Err(SecurityGateError::new(
                "SCANNER_ERROR",
                format!("Malware scan failed closed: {err}"),
            ));
        }
        if !scan.clean {
            return Err(SecurityGateError::new(
                "MALWARE_DETECTED",
                format!(
                    "File quarantined ({}).",
                    scan.signature.unwrap_or_else(|| "unknown threat".to_string())
                ),
            ));
        }
    }

    let mime = detect_mime_from_bytes(&data)?;
    if matches!(
        mime.as_str(),
        "application/zip"
            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ) {
        validate_zip_archive(&data)?;
        check_office_macros(&data)?;
    } else if mime == "application/vnd.ms-excel" {
        check_office_macros(&data)?;
    }

    if mime == "application/pdf" {
        let pages = estimate_pdf_page_count(&data);
        if pages > max_pdf_pages {
            return Err(SecurityGateError::new(
                "PDF_TOO_MANY_PAGES",
                format!("PDF exceeds maximum allowed page count ({max_pdf_pages})."),
            ));
        }
    }

    Ok((mime, data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_magic_bytes_pdf_and_png() {
        assert_eq!(detect_mime_from_bytes(b"%PDF-1.7\n").unwrap(), "application/pdf");
        assert_eq!(
            detect_mime_from_bytes(b"\x89PNG\r\n\x1a\n\x00\x00").unwrap(),
            "image/png"
        );
    }

    #[test]
    fn test_rejects_nul_binary() {
        let err = detect_mime_from_bytes(b"hello\x00world").unwrap_err();
        assert_eq!(err.code, "UNSUPPORTED_BINARY");
    }

    #[test]
    fn test_pdf_page_count_ignores_pages() {
        let sample = b"/Type /Pages /Count 2 /Type /Page /Type /Page";
        assert_eq!(estimate_pdf_page_count(sample), 2);
    }
}
