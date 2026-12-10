use calamine::{open_workbook_auto_from_rs, Data, Reader};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::Cursor;

use crate::normalizer::{normalize_indian_amount, normalize_indian_date};

pub const CSV_ENGINE_VERSION: &str = "orvexa-core-rs-csv@0.1";
pub const EXCEL_ENGINE_VERSION: &str = "orvexa-core-rs-calamine@0.1";

const TOTAL_ROW_MARKERS: [&str; 5] = [
    "total",
    "grand total",
    "sub total",
    "subtotal",
    "closing total",
];

fn decode_csv_bytes(data: &[u8]) -> String {
    let slice = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
    if let Ok(s) = std::str::from_utf8(slice) {
        return s.to_string();
    }
    let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(slice);
    cow.into_owned()
}

pub fn detect_csv_delimiter(sample_text: &str) -> Result<u8, String> {
    let lines: Vec<&str> = sample_text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .take(10)
        .collect();
    if lines.is_empty() {
        return Err("CSV file contains no non-empty rows.".to_string());
    }
    let header = lines[0];
    let candidates = [b',', b';', b'\t', b'|'];
    let mut non_zero: Vec<(u8, usize)> = candidates
        .iter()
        .map(|&d| (d, header.bytes().filter(|&b| b == d).count()))
        .filter(|(_, c)| *c > 0)
        .collect();
    if non_zero.is_empty() {
        return Err("Could not detect CSV delimiter in header row.".to_string());
    }
    non_zero.sort_by(|a, b| b.1.cmp(&a.1));
    if non_zero.len() > 1 && non_zero[0].1 == non_zero[1].1 {
        return Err(format!(
            "Ambiguous CSV delimiter between '{}' and '{}'.",
            non_zero[0].0 as char, non_zero[1].0 as char
        ));
    }
    Ok(non_zero[0].0)
}

fn is_totals_row(row: &Map<String, Value>) -> bool {
    for val in row.values() {
        let text = match val {
            Value::String(s) => s.trim().to_lowercase(),
            _ => continue,
        };
        if TOTAL_ROW_MARKERS.contains(&text.as_str()) || text.starts_with("total ") {
            return true;
        }
    }
    false
}

fn normalize_tabular_cell(key: &str, raw_val: Value, fy: &str) -> Value {
    let lowered = key.to_lowercase();
    let is_amount_col = ["amount", "debit", "credit", "balance", "withdrawal", "deposit", "gain", "pnl"]
        .iter()
        .any(|tok| lowered.contains(tok));
    let is_date_col = lowered.contains("date");

    match raw_val {
        Value::Null => {
            if is_amount_col {
                json!(0.0)
            } else {
                Value::Null
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if is_amount_col {
                if trimmed.is_empty() {
                    return json!(0.0);
                }
                let amt = normalize_indian_amount(Some(trimmed), true);
                return if amt.is_valid {
                    json!(amt.value.unwrap_or(0.0))
                } else {
                    Value::String(trimmed.to_string())
                };
            }
            if is_date_col && !trimmed.is_empty() {
                if let Ok(dt) = normalize_indian_date(trimmed, Some(fy), None) {
                    if let Some(iso) = dt.iso_date {
                        return Value::String(iso);
                    }
                }
            }
            Value::String(trimmed.to_string())
        }
        other => other,
    }
}

pub fn extract_csv_records(
    data: &[u8],
    doc_id: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    doc_type: &str,
    pipeline_version: &str,
) -> Result<Vec<Value>, String> {
    let text = decode_csv_bytes(data);
    let delimiter = detect_csv_delimiter(&text)?;
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .flexible(true)
        .from_reader(text.as_bytes());

    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| format!("CSV header error: {e}"))?
        .iter()
        .map(|h| h.trim().to_string())
        .collect();
    if headers.is_empty() {
        return Err("CSV header row is missing.".to_string());
    }

    let mut cleaned_rows: Vec<Value> = Vec::new();
    let mut skipped_totals = 0usize;

    for (idx, result) in rdr.records().enumerate() {
        let record = result.map_err(|e| format!("CSV parse error at row {}: {e}", idx + 2))?;
        let mut raw_map = Map::new();
        let mut has_any = false;
        for (col_idx, header) in headers.iter().enumerate() {
            let val = record.get(col_idx).unwrap_or("").trim();
            if !val.is_empty() {
                has_any = true;
            }
            raw_map.insert(header.clone(), Value::String(val.to_string()));
        }
        if !has_any {
            continue;
        }
        if is_totals_row(&raw_map) {
            skipped_totals += 1;
            continue;
        }
        let mut norm_map = Map::new();
        norm_map.insert("_row".to_string(), json!(idx + 2));
        for (k, v) in raw_map {
            let normalized = normalize_tabular_cell(&k, v, fy);
            norm_map.insert(k, normalized);
        }
        cleaned_rows.push(Value::Object(norm_map));
    }

    let mut validations = vec![json!({
        "rule": "csv_delimiter_detected",
        "status": "pass",
        "message": format!("delimiter='{}'", delimiter as char)
    })];
    if skipped_totals > 0 {
        validations.push(json!({
            "rule": "totals_rows_excluded",
            "status": "pass",
            "message": format!("Excluded {skipped_totals} totals row(s).")
        }));
    }

    let status = if cleaned_rows.is_empty() { "NEEDS_REVIEW" } else { "VALID" };
    let row_count = cleaned_rows.len();
    Ok(vec![json!({
        "doc_id": doc_id,
        "doc_type": doc_type,
        "client_id": client_id,
        "firm_id": firm_id,
        "fy": fy,
        "ay": ay,
        "field": "rows",
        "value": cleaned_rows,
        "raw_value": format!("{row_count} rows"),
        "source": {
            "page": null,
            "bbox": null,
            "text": format!("CSV header: {}", headers.join(",")),
            "page_rotation": 0,
            "source_dimensions": null
        },
        "method": "csv_parse",
        "engine_version": CSV_ENGINE_VERSION,
        "pipeline_version": pipeline_version,
        "extraction_version": 1,
        "currency": null,
        "ocr_confidence": null,
        "map_confidence": null,
        "validation": validations,
        "status": status
    })])
}

fn calamine_cell_to_value(cell: &Data) -> Value {
    match cell {
        Data::Empty => Value::Null,
        Data::String(s) => Value::String(s.trim().to_string()),
        Data::Float(f) => json!(f),
        Data::Int(i) => json!(i),
        Data::Bool(b) => json!(b),
        Data::DateTime(dt) => {
            if let Some(naive) = dt.as_datetime() {
                Value::String(naive.format("%Y-%m-%dT%H:%M:%S").to_string())
            } else {
                Value::String(dt.to_string())
            }
        }
        Data::DateTimeIso(s) | Data::DurationIso(s) => Value::String(s.clone()),
        Data::Error(e) => Value::String(format!("#ERROR:{e:?}")),
    }
}

pub fn extract_excel_records(
    data: &[u8],
    doc_id: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    doc_type: &str,
    pipeline_version: &str,
) -> Result<Vec<Value>, String> {
    let cursor = Cursor::new(data.to_vec());
    let mut workbook = open_workbook_auto_from_rs(cursor)
        .map_err(|e| format!("Could not open Excel workbook: {e}"))?;

    let mut all_rows: Vec<Value> = Vec::new();
    let sheet_names = workbook.sheet_names().to_vec();

    for sheet_name in sheet_names {
        let Ok(range) = workbook.worksheet_range(&sheet_name) else {
            continue;
        };
        let mut rows_iter = range.rows();
        let Some(header_row) = rows_iter.next() else {
            continue;
        };

        let mut headers: Vec<String> = Vec::new();
        let mut header_counts: HashMap<String, usize> = HashMap::new();
        for cell in header_row {
            let base = match calamine_cell_to_value(cell) {
                Value::String(s) if !s.is_empty() => s,
                Value::Number(n) => n.to_string(),
                _ => format!("col_{}", headers.len() + 1),
            };
            let count = header_counts.entry(base.clone()).or_insert(0);
            *count += 1;
            if *count == 1 {
                headers.push(base);
            } else {
                headers.push(format!("{base}_{count}"));
            }
        }

        for (row_offset, row) in rows_iter.enumerate() {
            let mut raw_map = Map::new();
            let mut has_any = false;
            for (col_idx, header) in headers.iter().enumerate() {
                let val = row
                    .get(col_idx)
                    .map(calamine_cell_to_value)
                    .unwrap_or(Value::Null);
                if !val.is_null() && val != Value::String(String::new()) {
                    has_any = true;
                }
                raw_map.insert(header.clone(), val);
            }
            if !has_any {
                continue;
            }
            if is_totals_row(&raw_map) {
                continue;
            }
            let mut norm_map = Map::new();
            norm_map.insert("_sheet".to_string(), Value::String(sheet_name.clone()));
            norm_map.insert("_row".to_string(), json!(row_offset + 2));
            for (k, v) in raw_map {
                norm_map.insert(k.clone(), normalize_tabular_cell(&k, v, fy));
            }
            all_rows.push(Value::Object(norm_map));
        }
    }

    let status = if all_rows.is_empty() { "NEEDS_REVIEW" } else { "VALID" };
    let row_count = all_rows.len();
    Ok(vec![json!({
        "doc_id": doc_id,
        "doc_type": doc_type,
        "client_id": client_id,
        "firm_id": firm_id,
        "fy": fy,
        "ay": ay,
        "field": "rows",
        "value": all_rows,
        "raw_value": format!("{row_count} rows"),
        "source": {
            "page": null,
            "bbox": null,
            "text": "Excel workbook",
            "page_rotation": 0,
            "source_dimensions": null
        },
        "method": "excel_parse",
        "engine_version": EXCEL_ENGINE_VERSION,
        "pipeline_version": pipeline_version,
        "extraction_version": 1,
        "currency": null,
        "ocr_confidence": null,
        "map_confidence": null,
        "validation": [{"rule": "excel_workbook_parsed", "status": "pass"}],
        "status": status
    })])
}
