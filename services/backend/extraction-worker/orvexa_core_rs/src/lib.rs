mod ais_json;
mod classifier;
mod normalizer;
mod reconciler;
mod security_gate;
mod tabular;

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use std::path::Path;

fn json_value_to_py(py: Python<'_>, val: &serde_json::Value) -> PyResult<PyObject> {
    match val {
        serde_json::Value::Null => Ok(py.None()),
        serde_json::Value::Bool(b) => Ok((*b).into_pyobject(py)?.to_owned().into_any().unbind()),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i.into_pyobject(py)?.into_any().unbind())
            } else if let Some(u) = n.as_u64() {
                Ok(u.into_pyobject(py)?.into_any().unbind())
            } else {
                Ok(n.as_f64().unwrap_or(0.0).into_pyobject(py)?.into_any().unbind())
            }
        }
        serde_json::Value::String(s) => Ok(s.into_pyobject(py)?.into_any().unbind()),
        serde_json::Value::Array(arr) => {
            let list = PyList::empty(py);
            for item in arr {
                list.append(json_value_to_py(py, item)?)?;
            }
            Ok(list.into_any().unbind())
        }
        serde_json::Value::Object(map) => {
            let dict = PyDict::new(py);
            for (k, v) in map {
                dict.set_item(k, json_value_to_py(py, v)?)?;
            }
            Ok(dict.into_any().unbind())
        }
    }
}

#[pyfunction]
fn detect_mime_from_bytes(data: &[u8]) -> PyResult<String> {
    security_gate::detect_mime_from_bytes(data)
        .map_err(|e| PyValueError::new_err(format!("{}:{}", e.code, e.message)))
}

#[pyfunction]
#[pyo3(signature = (file_path, clamav_bin=None, require_scanner=false, max_pdf_pages=100))]
fn run_security_gate(
    py: Python<'_>,
    file_path: &str,
    clamav_bin: Option<&str>,
    require_scanner: bool,
    max_pdf_pages: usize,
) -> PyResult<(String, Vec<u8>)> {
    let res = py.allow_threads(|| {
        security_gate::run_security_gate(
            Path::new(file_path),
            clamav_bin,
            require_scanner,
            max_pdf_pages,
        )
    });
    res.map_err(|e| PyValueError::new_err(format!("{}:{}", e.code, e.message)))
}

#[pyfunction]
fn is_garbled_text(text: &str) -> bool {
    classifier::is_garbled_text(text)
}

#[pyfunction]
#[pyo3(signature = (mime, data, filename="", text_sample="", declared_doc_type=None))]
fn classify_document(
    py: Python<'_>,
    mime: &str,
    data: &[u8],
    filename: &str,
    text_sample: &str,
    declared_doc_type: Option<&str>,
) -> PyResult<PyObject> {
    let res = classifier::classify_document(mime, data, filename, text_sample, declared_doc_type);
    let dict = PyDict::new(py);
    dict.set_item("doc_type", res.doc_type)?;
    dict.set_item("confidence", res.confidence)?;
    dict.set_item("route_tier", res.route_tier)?;
    dict.set_item("needs_review", res.needs_review)?;
    dict.set_item("is_aadhaar_card", res.is_aadhaar_card)?;
    dict.set_item("text_garbled", res.text_garbled)?;
    dict.set_item("reasons", res.reasons)?;
    Ok(dict.into_any().unbind())
}

#[pyfunction]
#[pyo3(signature = (raw=None, dr_is_negative=true))]
fn normalize_indian_amount(py: Python<'_>, raw: Option<&str>, dr_is_negative: bool) -> PyResult<PyObject> {
    let res = normalizer::normalize_indian_amount(raw, dr_is_negative);
    let dict = PyDict::new(py);
    dict.set_item("value", res.value)?;
    dict.set_item("raw_value", res.raw_value)?;
    dict.set_item("is_valid", res.is_valid)?;
    dict.set_item("reason", res.reason)?;
    Ok(dict.into_any().unbind())
}

#[pyfunction]
#[pyo3(signature = (raw, fy=None, prefer_day_first=None))]
fn normalize_indian_date(
    py: Python<'_>,
    raw: &str,
    fy: Option<&str>,
    prefer_day_first: Option<bool>,
) -> PyResult<PyObject> {
    let res = normalizer::normalize_indian_date(raw, fy, prefer_day_first)
        .map_err(PyValueError::new_err)?;
    let dict = PyDict::new(py);
    dict.set_item("iso_date", res.iso_date)?;
    dict.set_item("raw_value", res.raw_value)?;
    dict.set_item("ambiguous", res.ambiguous)?;
    dict.set_item("in_fy", res.in_fy)?;
    dict.set_item("reason", res.reason)?;
    Ok(dict.into_any().unbind())
}

#[pyfunction]
fn fy_to_ay(fy: &str) -> PyResult<String> {
    normalizer::fy_to_ay(fy).map_err(PyValueError::new_err)
}

#[pyfunction]
fn extract_ais_json(
    py: Python<'_>,
    data: &[u8],
    doc_id: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    doc_type: &str,
    pipeline_version: &str,
) -> PyResult<PyObject> {
    let records = ais_json::extract_ais_json(
        data,
        doc_id,
        client_id,
        firm_id,
        fy,
        ay,
        doc_type,
        pipeline_version,
    )
    .map_err(PyValueError::new_err)?;
    json_value_to_py(py, &serde_json::Value::Array(records))
}

#[pyfunction]
fn extract_csv_records(
    py: Python<'_>,
    data: &[u8],
    doc_id: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    doc_type: &str,
    pipeline_version: &str,
) -> PyResult<PyObject> {
    let records = tabular::extract_csv_records(
        data,
        doc_id,
        client_id,
        firm_id,
        fy,
        ay,
        doc_type,
        pipeline_version,
    )
    .map_err(PyValueError::new_err)?;
    json_value_to_py(py, &serde_json::Value::Array(records))
}

#[pyfunction]
fn extract_excel_records(
    py: Python<'_>,
    data: &[u8],
    doc_id: &str,
    client_id: &str,
    firm_id: &str,
    fy: &str,
    ay: &str,
    doc_type: &str,
    pipeline_version: &str,
) -> PyResult<PyObject> {
    let records = tabular::extract_excel_records(
        data,
        doc_id,
        client_id,
        firm_id,
        fy,
        ay,
        doc_type,
        pipeline_version,
    )
    .map_err(PyValueError::new_err)?;
    json_value_to_py(py, &serde_json::Value::Array(records))
}

#[pyfunction]
#[pyo3(signature = (fy, documents_json, profile_pan=None, profile_name=None, name_similarity_threshold=0.85))]
fn reconcile_client_case(
    py: Python<'_>,
    fy: &str,
    documents_json: &str,
    profile_pan: Option<&str>,
    profile_name: Option<&str>,
    name_similarity_threshold: f64,
) -> PyResult<PyObject> {
    let docs: Vec<serde_json::Value> = serde_json::from_str(documents_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid documents JSON: {e}")))?;
    let findings = reconciler::reconcile_client_case(
        fy,
        profile_pan,
        profile_name,
        &docs,
        name_similarity_threshold,
    );
    let val = serde_json::to_value(findings).map_err(|e| PyValueError::new_err(e.to_string()))?;
    json_value_to_py(py, &val)
}

#[pymodule]
fn orvexa_core_rs(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(detect_mime_from_bytes, m)?)?;
    m.add_function(wrap_pyfunction!(run_security_gate, m)?)?;
    m.add_function(wrap_pyfunction!(is_garbled_text, m)?)?;
    m.add_function(wrap_pyfunction!(classify_document, m)?)?;
    m.add_function(wrap_pyfunction!(normalize_indian_amount, m)?)?;
    m.add_function(wrap_pyfunction!(normalize_indian_date, m)?)?;
    m.add_function(wrap_pyfunction!(fy_to_ay, m)?)?;
    m.add_function(wrap_pyfunction!(extract_ais_json, m)?)?;
    m.add_function(wrap_pyfunction!(extract_csv_records, m)?)?;
    m.add_function(wrap_pyfunction!(extract_excel_records, m)?)?;
    m.add_function(wrap_pyfunction!(reconcile_client_case, m)?)?;
    Ok(())
}
