use napi::bindgen_prelude::*;
use napi_derive::napi;

fn is_formula_prefix(byte: u8) -> bool {
    matches!(byte, b'=' | b'+' | b'-' | b'@' | b'\t' | b'\r')
}

fn sanitize_csv_cell(cell: &str) -> String {
    if cell.is_empty() {
        return String::new();
    }
    let bytes = cell.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"' {
        let inner = &cell[1..cell.len() - 1];
        if let Some(&first) = inner.as_bytes().first() {
            if is_formula_prefix(first) && inner.parse::<f64>().is_err() {
                return format!("\"'{}", &cell[1..]);
            }
        }
        return cell.to_string();
    }
    if is_formula_prefix(bytes[0]) && cell.parse::<f64>().is_err() {
        return format!("'{cell}");
    }
    cell.to_string()
}

#[napi]
pub fn sanitize_csv_formula_buffer(input: Buffer) -> Buffer {
    let text = String::from_utf8_lossy(input.as_ref());
    let mut out = String::with_capacity(text.len() + 64);
    let mut first_line = true;

    for line in text.split('\n') {
        let clean_line = line.strip_suffix('\r').unwrap_or(line);
        if !first_line {
            out.push('\n');
        }
        first_line = false;
        if clean_line.is_empty() {
            continue;
        }
        let mut current = String::new();
        let mut in_quotes = false;
        let bytes = clean_line.as_bytes();
        let mut i = 0;
        let mut first_cell = true;
        while i < bytes.len() {
            let ch = clean_line[i..].chars().next().unwrap();
            let ch_len = ch.len_utf8();
            if ch == '"' {
                if in_quotes && clean_line[i + ch_len..].starts_with('"') {
                    current.push_str("\"\"");
                    i += ch_len * 2;
                    continue;
                }
                in_quotes = !in_quotes;
                current.push('"');
            } else if ch == ',' && !in_quotes {
                if !first_cell {
                    out.push(',');
                }
                first_cell = false;
                out.push_str(&sanitize_csv_cell(&current));
                current.clear();
            } else {
                current.push(ch);
            }
            i += ch_len;
        }
        if !first_cell {
            out.push(',');
        }
        out.push_str(&sanitize_csv_cell(&current));
    }
    Buffer::from(out.into_bytes())
}

#[napi]
pub fn matches_file_signature(file_type: String, buf: Buffer) -> bool {
    let b = buf.as_ref();
    if b.is_empty() {
        return false;
    }
    match file_type.as_str() {
        "PDF" => b.starts_with(b"%PDF-"),
        "PNG" => b.starts_with(b"\x89PNG\r\n\x1a\n"),
        "JPG" | "JPEG" => b.starts_with(b"\xff\xd8\xff"),
        "WEBP" => b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP",
        "XLS" | "DOC" => b.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
        "XLSX" => {
            b.starts_with(b"PK\x03\x04")
                && !b.windows(b"vbaProject.bin".len()).any(|w| w == b"vbaProject.bin")
                && b.windows(b"xl/workbook.xml".len()).any(|w| w == b"xl/workbook.xml")
        }
        "DOCX" => {
            b.starts_with(b"PK\x03\x04")
                && !b.windows(b"vbaProject.bin".len()).any(|w| w == b"vbaProject.bin")
                && b.windows(b"[Content_Types].xml".len()).any(|w| w == b"[Content_Types].xml")
                && b.windows(b"word/document.xml".len()).any(|w| w == b"word/document.xml")
        }
        "CSV" | "OTHER" => !b.contains(&0) && std::str::from_utf8(b).is_ok(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::sanitize_csv_cell;

    #[test]
    fn signed_numeric_cells_are_preserved_but_formulas_are_neutralized() {
        assert_eq!(sanitize_csv_cell("-500.00"), "-500.00");
        assert_eq!(sanitize_csv_cell("\"-500.00\""), "\"-500.00\"");
        assert_eq!(sanitize_csv_cell("+1+1"), "'+1+1");
        assert_eq!(sanitize_csv_cell("\"+1+1\""), "\"'+1+1\"");
    }
}
