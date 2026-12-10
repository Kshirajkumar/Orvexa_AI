use serde_json::{json, Value};

use crate::normalizer::normalize_indian_amount;

pub const ENGINE_VERSION: &str = "orvexa-core-rs-json@0.1";

fn make_record(
    doc_id: &str,
    doc_type: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    pipeline_version: &str,
    field_name: &str,
    value: Value,
    raw_value: Option<String>,
    snippet: &str,
) -> Value {
    let is_num = value.is_number();
    let status = if value.is_null() { "MISSING" } else { "VALID" };
    json!({
        "doc_id": doc_id,
        "doc_type": doc_type,
        "client_id": client_id,
        "firm_id": firm_id,
        "fy": fy,
        "ay": ay,
        "field": field_name,
        "value": value,
        "raw_value": raw_value,
        "source": {
            "page": null,
            "bbox": null,
            "text": snippet,
            "page_rotation": 0,
            "source_dimensions": null
        },
        "method": "json_parse",
        "engine_version": ENGINE_VERSION,
        "pipeline_version": pipeline_version,
        "extraction_version": 1,
        "currency": if is_num { Value::String("INR".to_string()) } else { Value::Null },
        "ocr_confidence": null,
        "map_confidence": null,
        "validation": [{"rule": "ais_json_schema", "status": "pass"}],
        "status": status
    })
}

fn value_as_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

pub fn extract_ais_json(
    data: &[u8],
    doc_id: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    doc_type: &str,
    pipeline_version: &str,
) -> Result<Vec<Value>, String> {
    let clean = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
    let payload: Value =
        serde_json::from_slice(clean).map_err(|e| format!("Invalid JSON: {e}"))?;
    if !payload.is_object() {
        return Err("AIS/TIS JSON root must be an object.".to_string());
    }

    let root = payload
        .get("ais")
        .filter(|v| v.is_object())
        .unwrap_or(&payload);
    let header = root
        .get("header")
        .filter(|v| v.is_object())
        .unwrap_or(root);

    let mut records = Vec::new();

    if let Some(pan_val) = header
        .get("pan")
        .or_else(|| root.get("pan"))
        .or_else(|| payload.get("pan"))
        .filter(|v| !v.is_null())
    {
        let raw = value_as_str(pan_val);
        let cleaned = raw.trim().to_uppercase();
        if !cleaned.is_empty() {
            records.push(make_record(
                doc_id,
                doc_type,
                client_id,
                firm_id,
                fy,
                ay,
                pipeline_version,
                "pan",
                Value::String(cleaned),
                Some(raw.clone()),
                &format!("pan={raw}"),
            ));
        }
    }

    if let Some(name_val) = header
        .get("taxpayerName")
        .or_else(|| header.get("name"))
        .or_else(|| root.get("name"))
        .filter(|v| !v.is_null())
    {
        let raw = value_as_str(name_val);
        let cleaned = raw.trim().to_string();
        if !cleaned.is_empty() {
            records.push(make_record(
                doc_id,
                doc_type,
                client_id,
                firm_id,
                fy,
                ay,
                pipeline_version,
                "taxpayer_name",
                Value::String(cleaned),
                Some(raw.clone()),
                &format!("taxpayerName={raw}"),
            ));
        }
    }

    if let Some(tds_entries) = root
        .get("tdsTcsDetails")
        .or_else(|| root.get("tds_details"))
        .and_then(|v| v.as_array())
    {
        if !tds_entries.is_empty() {
            let mut normalized_tds = Vec::new();
            let mut total_tds = 0.0_f64;
            for entry in tds_entries {
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                let tan = obj
                    .get("tan")
                    .or_else(|| obj.get("deductorTan"))
                    .map(value_as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_uppercase();
                let amt_raw = obj
                    .get("tdsDeposited")
                    .or_else(|| obj.get("tdsDeducted"))
                    .or_else(|| obj.get("amount"))
                    .map(value_as_str)
                    .unwrap_or_else(|| "0".to_string());
                let amt = normalize_indian_amount(Some(&amt_raw), true);
                let tds_val = if amt.is_valid { amt.value.unwrap_or(0.0) } else { 0.0 };
                total_tds += tds_val;
                let deductor_name = obj
                    .get("deductorName")
                    .map(value_as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let section = obj
                    .get("section")
                    .map(value_as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                normalized_tds.push(json!({
                    "tan": tan,
                    "deductor_name": deductor_name,
                    "tds_deposited": tds_val,
                    "section": section,
                }));
            }
            let rounded_total = (total_tds * 100.0).round() / 100.0;
            let count = normalized_tds.len();
            records.push(make_record(
                doc_id,
                doc_type,
                client_id,
                firm_id,
                fy,
                ay,
                pipeline_version,
                "tds_entries",
                Value::Array(normalized_tds),
                Some(format!("{count} entries")),
                "tdsTcsDetails",
            ));
            records.push(make_record(
                doc_id,
                doc_type,
                client_id,
                firm_id,
                fy,
                ay,
                pipeline_version,
                "tds_total",
                json!(rounded_total),
                Some(rounded_total.to_string()),
                &format!("tds_total={rounded_total}"),
            ));
        }
    }

    if let Some(sft_entries) = root
        .get("sftDetails")
        .or_else(|| root.get("sft"))
        .and_then(|v| v.as_array())
    {
        if !sft_entries.is_empty() {
            let mut interest_total = 0.0_f64;
            let mut dividend_total = 0.0_f64;
            for entry in sft_entries {
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                let code = obj
                    .get("informationCode")
                    .or_else(|| obj.get("category"))
                    .map(value_as_str)
                    .unwrap_or_default()
                    .to_uppercase();
                let amt_raw = obj
                    .get("reportedValue")
                    .or_else(|| obj.get("amount"))
                    .map(value_as_str)
                    .unwrap_or_else(|| "0".to_string());
                let amt = normalize_indian_amount(Some(&amt_raw), true);
                let val = if amt.is_valid { amt.value.unwrap_or(0.0) } else { 0.0 };
                if code.contains("INTEREST") || code.contains("SFT-016") {
                    interest_total += val;
                } else if code.contains("DIVIDEND") || code.contains("SFT-015") {
                    dividend_total += val;
                }
            }
            if interest_total > 0.0 {
                let rounded = (interest_total * 100.0).round() / 100.0;
                records.push(make_record(
                    doc_id,
                    doc_type,
                    client_id,
                    firm_id,
                    fy,
                    ay,
                    pipeline_version,
                    "ais_interest_income",
                    json!(rounded),
                    Some(rounded.to_string()),
                    "sftDetails.interest",
                ));
            }
            if dividend_total > 0.0 {
                let rounded = (dividend_total * 100.0).round() / 100.0;
                records.push(make_record(
                    doc_id,
                    doc_type,
                    client_id,
                    firm_id,
                    fy,
                    ay,
                    pipeline_version,
                    "ais_dividend_income",
                    json!(rounded),
                    Some(rounded.to_string()),
                    "sftDetails.dividend",
                ));
            }
        }
    }

    Ok(records)
}
