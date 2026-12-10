use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use strsim::normalized_levenshtein;

use crate::normalizer::normalize_indian_date;

static PAN_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Z]{5}[0-9]{4}[A-Z]$").unwrap());
static TAN_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Z]{4}[0-9]{5}[A-Z]$").unwrap());

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReconciliationFinding {
    pub rule: String,
    pub status: String,
    pub field: String,
    pub message: String,
    pub sources: Vec<Value>,
}

fn val_as_f64(v: Option<&Value>) -> Option<f64> {
    let v = v?;
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().replace(',', "").parse::<f64>().ok(),
        _ => None,
    }
}

pub fn validate_pan(
    pan: &str,
    expected_pan: Option<&str>,
    require_individual: bool,
) -> Vec<ReconciliationFinding> {
    let mut findings = Vec::new();
    let cleaned = pan.trim().to_uppercase();
    if !PAN_RE.is_match(&cleaned) {
        findings.push(ReconciliationFinding {
            rule: "pan_format".to_string(),
            status: "NEEDS_REVIEW".to_string(),
            field: "pan".to_string(),
            message: format!("PAN '{cleaned}' does not match expected 10-character format."),
            sources: vec![],
        });
        return findings;
    }

    if require_individual && cleaned.as_bytes().get(3).copied() != Some(b'P') {
        let ch = cleaned.chars().nth(3).unwrap_or('?');
        findings.push(ReconciliationFinding {
            rule: "pan_holder_type".to_string(),
            status: "CONFLICT".to_string(),
            field: "pan".to_string(),
            message: format!("PAN 4th character is '{ch}', expected 'P' (Individual) for ITR-1/ITR-2."),
            sources: vec![],
        });
    }

    if let Some(exp) = expected_pan {
        let exp_clean = exp.trim().to_uppercase();
        if !exp_clean.is_empty() && exp_clean != cleaned {
            findings.push(ReconciliationFinding {
                rule: "pan_profile_match".to_string(),
                status: "CONFLICT".to_string(),
                field: "pan".to_string(),
                message: "Document PAN does not match client profile PAN.".to_string(),
                sources: vec![
                    json!({"source": "document", "value": cleaned}),
                    json!({"source": "client_profile", "value": exp_clean}),
                ],
            });
        }
    }

    findings
}

pub fn validate_bank_roll_forward(
    doc_id: &str,
    opening_balance: f64,
    closing_balance: f64,
    rows: &[Value],
    tolerance: f64,
) -> Vec<ReconciliationFinding> {
    let mut findings = Vec::new();
    let mut running = opening_balance;
    let mut total_credits = 0.0_f64;
    let mut total_debits = 0.0_f64;

    for (idx, row) in rows.iter().enumerate() {
        let Some(obj) = row.as_object() else {
            continue;
        };
        let credit = val_as_f64(
            obj.get("credit")
                .or_else(|| obj.get("Credit"))
                .or_else(|| obj.get("deposit")),
        )
        .unwrap_or(0.0);
        let debit = val_as_f64(
            obj.get("debit")
                .or_else(|| obj.get("Debit"))
                .or_else(|| obj.get("withdrawal")),
        )
        .unwrap_or(0.0);
        total_credits += credit;
        total_debits += debit;
        running = ((running + credit - debit) * 100.0).round() / 100.0;

        if let Some(row_bal) = val_as_f64(obj.get("balance").or_else(|| obj.get("Balance"))) {
            if (running - row_bal).abs() > tolerance {
                findings.push(ReconciliationFinding {
                    rule: "bank_row_roll_forward".to_string(),
                    status: "CONFLICT".to_string(),
                    field: "closing_balance".to_string(),
                    message: format!(
                        "Row {} balance mismatch (expected {running}, got {row_bal}); possible missed row or page break.",
                        idx + 1
                    ),
                    sources: vec![json!({"doc_id": doc_id, "row": idx + 1, "expected": running, "actual": row_bal})],
                });
                return findings;
            }
        }
    }

    let expected_closing = ((opening_balance + total_credits - total_debits) * 100.0).round() / 100.0;
    if (expected_closing - closing_balance).abs() > tolerance {
        findings.push(ReconciliationFinding {
            rule: "bank_statement_roll_forward".to_string(),
            status: "CONFLICT".to_string(),
            field: "closing_balance".to_string(),
            message: format!(
                "Roll-forward mismatch: opening ({opening_balance}) + credits ({total_credits}) - debits ({total_debits}) = {expected_closing}, but closing balance is {closing_balance}."
            ),
            sources: vec![json!({"doc_id": doc_id, "expected_closing": expected_closing, "closing_balance": closing_balance})],
        });
    }
    findings
}

pub fn validate_form16_math(
    doc_id: &str,
    fields: &serde_json::Map<String, Value>,
    tolerance: f64,
) -> Vec<ReconciliationFinding> {
    let mut findings = Vec::new();
    let gross = val_as_f64(fields.get("gross_salary"));
    let exempt = val_as_f64(fields.get("allowances_exempt_u_s_10")).unwrap_or(0.0);
    let std_ded = val_as_f64(fields.get("standard_deduction")).unwrap_or(0.0);
    let prof_tax = val_as_f64(fields.get("professional_tax")).unwrap_or(0.0);
    let sal_income = val_as_f64(fields.get("income_from_salary"));

    if let (Some(g), Some(s)) = (gross, sal_income) {
        let expected = g - exempt - std_ded - prof_tax;
        if (s - expected).abs() > tolerance {
            findings.push(ReconciliationFinding {
                rule: "form16_salary_components_sum".to_string(),
                status: "CONFLICT".to_string(),
                field: "income_from_salary".to_string(),
                message: format!(
                    "Income from salary ({s}) does not equal gross salary minus deductions ({expected})."
                ),
                sources: vec![json!({"doc_id": doc_id, "expected": expected, "actual": s})],
            });
        }
    }

    if let (Some(quarterly), Some(total_tds)) = (
        fields.get("quarterly_tds").and_then(|v| v.as_array()),
        val_as_f64(fields.get("total_tds")),
    ) {
        if !quarterly.is_empty() {
            let q_sum: f64 = quarterly
                .iter()
                .filter_map(|q| q.as_object())
                .map(|q| val_as_f64(q.get("tds_deducted")).unwrap_or(0.0))
                .sum();
            if (q_sum - total_tds).abs() > 10.0 {
                findings.push(ReconciliationFinding {
                    rule: "form16_quarterly_tds_sum".to_string(),
                    status: "CONFLICT".to_string(),
                    field: "total_tds".to_string(),
                    message: format!(
                        "Total TDS ({total_tds}) does not match sum of quarterly TDS ({q_sum})."
                    ),
                    sources: vec![json!({"doc_id": doc_id, "quarterly_sum": q_sum, "total_tds": total_tds})],
                });
            }
        }
    }

    findings
}

pub fn reconcile_client_case(
    fy: &str,
    profile_pan: Option<&str>,
    profile_name: Option<&str>,
    documents: &[Value],
    name_similarity_threshold: f64,
) -> Vec<ReconciliationFinding> {
    let mut findings = Vec::new();
    let mut ais_tds_by_tan: HashMap<String, (String, f64)> = HashMap::new();
    let mut form16_tds_by_tan: Vec<(String, String, f64)> = Vec::new();
    let mut ais_interest: Option<(String, f64)> = None;
    let mut interest_certs: Vec<(String, f64)> = Vec::new();
    let mut broker_cg: Vec<(String, f64)> = Vec::new();
    let mut cas_cg: Vec<(String, f64)> = Vec::new();

    for doc in documents {
        let Some(doc_obj) = doc.as_object() else {
            continue;
        };
        let doc_id = doc_obj
            .get("doc_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let doc_type = doc_obj
            .get("doc_type")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let Some(fields) = doc_obj.get("fields").and_then(|v| v.as_object()) else {
            continue;
        };

        if let Some(pan) = fields.get("pan").and_then(|v| v.as_str()) {
            findings.extend(validate_pan(pan, profile_pan, true));
        }

        let doc_name = fields
            .get("taxpayer_name")
            .or_else(|| fields.get("employee_name"))
            .or_else(|| fields.get("name"))
            .and_then(|v| v.as_str());
        if let (Some(p_name), Some(d_name)) = (profile_name, doc_name) {
            let ratio = normalized_levenshtein(&p_name.trim().to_lowercase(), &d_name.trim().to_lowercase());
            if ratio < name_similarity_threshold {
                findings.push(ReconciliationFinding {
                    rule: "taxpayer_name_match".to_string(),
                    status: "NEEDS_REVIEW".to_string(),
                    field: "taxpayer_name".to_string(),
                    message: format!(
                        "Name similarity ({ratio:.2}) is below threshold ({name_similarity_threshold})."
                    ),
                    sources: vec![
                        json!({"doc_id": doc_id, "doc_name": d_name}),
                        json!({"client_profile": p_name}),
                    ],
                });
            }
        }

        if let Some(raw_date) = fields.get("document_date").and_then(|v| v.as_str()) {
            if let Ok(dt) = normalize_indian_date(raw_date, Some(fy), None) {
                if dt.ambiguous {
                    findings.push(ReconciliationFinding {
                        rule: "document_date_ambiguous".to_string(),
                        status: "NEEDS_REVIEW".to_string(),
                        field: "document_date".to_string(),
                        message: dt.reason.unwrap_or_else(|| "Ambiguous document date.".to_string()),
                        sources: vec![json!({"doc_id": doc_id, "raw_date": raw_date})],
                    });
                } else if dt.in_fy == Some(false) {
                    let iso = dt.iso_date.unwrap_or_default();
                    findings.push(ReconciliationFinding {
                        rule: "document_date_in_fy".to_string(),
                        status: "CONFLICT".to_string(),
                        field: "document_date".to_string(),
                        message: format!("Document date {iso} falls outside FY {fy}."),
                        sources: vec![json!({"doc_id": doc_id, "iso_date": iso, "fy": fy})],
                    });
                }
            }
        }

        match doc_type {
            "ais_json" | "tis_json" => {
                if let Some(entries) = fields.get("tds_entries").and_then(|v| v.as_array()) {
                    for entry in entries {
                        let Some(obj) = entry.as_object() else { continue };
                        let tan = obj
                            .get("tan")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_uppercase();
                        if !tan.is_empty() && TAN_RE.is_match(&tan) {
                            let amt = val_as_f64(obj.get("tds_deposited")).unwrap_or(0.0);
                            let entry_acc = ais_tds_by_tan.entry(tan).or_insert((doc_id.clone(), 0.0));
                            entry_acc.0 = doc_id.clone();
                            entry_acc.1 = ((entry_acc.1 + amt) * 100.0).round() / 100.0;
                        }
                    }
                }
                if let Some(int_val) = val_as_f64(fields.get("ais_interest_income")) {
                    ais_interest = Some((doc_id.clone(), int_val));
                }
            }
            "form16_part_a" | "form16_part_b" => {
                findings.extend(validate_form16_math(&doc_id, fields, 50.0));
                let tan = fields
                    .get("employer_tan")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_uppercase();
                if !tan.is_empty() {
                    if let Some(tds) = val_as_f64(fields.get("total_tds")) {
                        form16_tds_by_tan.push((doc_id.clone(), tan, tds));
                    }
                }
            }
            "bank_statement" => {
                if let (Some(open), Some(close), Some(rows)) = (
                    val_as_f64(fields.get("opening_balance")),
                    val_as_f64(fields.get("closing_balance")),
                    fields.get("rows").and_then(|v| v.as_array()),
                ) {
                    findings.extend(validate_bank_roll_forward(&doc_id, open, close, rows, 1.0));
                }
                if let Some(ic) = val_as_f64(fields.get("interest_credited")) {
                    interest_certs.push((doc_id.clone(), ic));
                }
            }
            "interest_certificate" => {
                if let Some(ia) = val_as_f64(fields.get("interest_amount")) {
                    interest_certs.push((doc_id.clone(), ia));
                }
            }
            "broker_capital_gains" => {
                if let Some(cg) = val_as_f64(fields.get("total_capital_gains")) {
                    broker_cg.push((doc_id.clone(), cg));
                }
            }
            "mutual_fund_cas" => {
                if let Some(cg) = val_as_f64(fields.get("total_capital_gains")) {
                    cas_cg.push((doc_id.clone(), cg));
                }
            }
            _ => {}
        }
    }

    for (f16_doc_id, tan, f16_tds) in form16_tds_by_tan {
        if let Some((ais_doc_id, ais_tds)) = ais_tds_by_tan.get(&tan) {
            if (f16_tds - ais_tds).abs() > 10.0 {
                findings.push(ReconciliationFinding {
                    rule: "form16_vs_ais_tds_by_tan".to_string(),
                    status: "CONFLICT".to_string(),
                    field: "total_tds".to_string(),
                    message: format!("TDS mismatch for TAN {tan}: Form 16 ({f16_tds}) vs AIS ({ais_tds})."),
                    sources: vec![
                        json!({"doc_id": f16_doc_id, "tan": tan, "tds": f16_tds}),
                        json!({"doc_id": ais_doc_id, "tan": tan, "tds": ais_tds}),
                    ],
                });
            }
        }
    }

    if let Some((ais_doc_id, ais_int_val)) = ais_interest {
        if !interest_certs.is_empty() {
            let cert_sum = (interest_certs.iter().map(|(_, v)| *v).sum::<f64>() * 100.0).round() / 100.0;
            if (cert_sum - ais_int_val).abs() > 50.0 {
                let doc_ids: Vec<String> = interest_certs.iter().map(|(d, _)| d.clone()).collect();
                findings.push(ReconciliationFinding {
                    rule: "interest_vs_ais_reconciliation".to_string(),
                    status: "CONFLICT".to_string(),
                    field: "interest_income".to_string(),
                    message: format!("Interest mismatch: Bank/Certificates ({cert_sum}) vs AIS ({ais_int_val})."),
                    sources: vec![
                        json!({"doc_ids": doc_ids, "interest": cert_sum}),
                        json!({"doc_id": ais_doc_id, "interest": ais_int_val}),
                    ],
                });
            }
        }
    }

    if !broker_cg.is_empty() && !cas_cg.is_empty() {
        let broker_sum = (broker_cg.iter().map(|(_, v)| *v).sum::<f64>() * 100.0).round() / 100.0;
        let cas_sum = (cas_cg.iter().map(|(_, v)| *v).sum::<f64>() * 100.0).round() / 100.0;
        if (broker_sum - cas_sum).abs() > 100.0 {
            let b_ids: Vec<String> = broker_cg.iter().map(|(d, _)| d.clone()).collect();
            let c_ids: Vec<String> = cas_cg.iter().map(|(d, _)| d.clone()).collect();
            findings.push(ReconciliationFinding {
                rule: "broker_cg_vs_cas".to_string(),
                status: "CONFLICT".to_string(),
                field: "total_capital_gains".to_string(),
                message: format!("Capital gains mismatch: Broker ({broker_sum}) vs CAS ({cas_sum})."),
                sources: vec![
                    json!({"doc_ids": b_ids, "capital_gains": broker_sum}),
                    json!({"doc_ids": c_ids, "capital_gains": cas_sum}),
                ],
            });
        }
    }

    findings
}
