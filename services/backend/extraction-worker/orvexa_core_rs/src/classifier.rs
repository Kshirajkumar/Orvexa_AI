use once_cell::sync::Lazy;
use regex::Regex;

static CID_GLYPH_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\(cid:\d+\)").unwrap());

const AADHAAR_DOC_KEYWORDS: [&str; 4] = [
    "unique identification authority of india",
    "uidai",
    "mera aadhaar",
    "government of india aadhaar",
];

#[derive(Debug, Clone, PartialEq)]
pub struct ClassificationResult {
    pub doc_type: String,
    pub confidence: f64,
    pub route_tier: String,
    pub needs_review: bool,
    pub is_aadhaar_card: bool,
    pub text_garbled: bool,
    pub reasons: Vec<String>,
}

pub fn is_garbled_text(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    if CID_GLYPH_RE.find_iter(text).count() >= 3 {
        return true;
    }
    let total = text.chars().count();
    if total == 0 {
        return false;
    }
    let bad = text
        .chars()
        .filter(|&ch| ch == '\u{fffd}' || ((ch as u32) < 32 && ch != '\n' && ch != '\r' && ch != '\t'))
        .count();
    (bad as f64 / total as f64) > 0.05
}

fn has_word(text: &str, word: &str) -> bool {
    let bytes = text.as_bytes();
    let w_bytes = word.as_bytes();
    if w_bytes.is_empty() || bytes.len() < w_bytes.len() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = text[start..].find(word) {
        let abs = start + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        let after_idx = abs + w_bytes.len();
        let after_ok = after_idx >= bytes.len() || !bytes[after_idx].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn detect_aadhaar_card(lowered_text: &str, lowered_name: &str) -> bool {
    if has_word(lowered_name, "aadhaar") || has_word(lowered_name, "aadhar") {
        return true;
    }
    AADHAAR_DOC_KEYWORDS.iter().any(|kw| lowered_text.contains(kw))
}

fn finalize(
    doc_type: &str,
    confidence: f64,
    route_tier: &str,
    declared_doc_type: Option<&str>,
    garbled: bool,
    reasons: Vec<String>,
    force_review: bool,
) -> ClassificationResult {
    let mut needs_review = force_review || confidence < 0.7;
    let mut out_reasons = reasons;
    if let Some(decl) = declared_doc_type {
        if !decl.is_empty() && decl != "general" && doc_type != "general" && decl != doc_type && confidence >= 0.8 {
            needs_review = true;
            out_reasons.push(format!("Possible mismatch: declared={decl}, detected={doc_type}."));
        }
    }
    ClassificationResult {
        doc_type: doc_type.to_string(),
        confidence,
        route_tier: route_tier.to_string(),
        needs_review,
        is_aadhaar_card: false,
        text_garbled: garbled,
        reasons: out_reasons,
    }
}

pub fn classify_document(
    mime: &str,
    data: &[u8],
    filename: &str,
    text_sample: &str,
    declared_doc_type: Option<&str>,
) -> ClassificationResult {
    let lowered_name = filename.to_lowercase();
    let garbled = is_garbled_text(text_sample);
    let lowered_text = if garbled {
        String::new()
    } else {
        text_sample.to_lowercase()
    };

    if detect_aadhaar_card(&lowered_text, &lowered_name) {
        return ClassificationResult {
            doc_type: "general".to_string(),
            confidence: 0.95,
            route_tier: "quarantine_aadhaar".to_string(),
            needs_review: true,
            is_aadhaar_card: true,
            text_garbled: garbled,
            reasons: vec!["Aadhaar card detected; blocked per UIDAI/DPDP intake policy.".to_string()],
        };
    }

    if mime == "application/json" {
        let clean_slice = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
        let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(clean_slice) else {
            return ClassificationResult {
                doc_type: "general".to_string(),
                confidence: 0.1,
                route_tier: "tier3_llm".to_string(),
                needs_review: true,
                is_aadhaar_card: false,
                text_garbled: garbled,
                reasons: vec!["Invalid JSON syntax.".to_string()],
            };
        };
        let keys_str = if let Some(obj) = parsed.as_object() {
            let keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
            serde_json::to_string(&keys).unwrap_or_default().to_lowercase()
        } else {
            "[]".to_string()
        };
        let (doc_type, conf) = if has_word(&lowered_name, "tis") || keys_str.contains("taxpayerinformationsummary") {
            ("tis_json", 0.98)
        } else if has_word(&lowered_name, "ais")
            || ["ais", "tdstcsdetails", "sft", "partb"]
                .iter()
                .any(|k| has_word(&keys_str, k) || keys_str.contains(k))
        {
            ("ais_json", 0.98)
        } else {
            ("general", 0.6)
        };
        return finalize(doc_type, conf, "tier0_structured", declared_doc_type, garbled, vec!["JSON structure matched.".to_string()], false);
    }

    if matches!(
        mime,
        "text/csv"
            | "application/vnd.ms-excel"
            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    ) {
        let hint = format!("{lowered_name} {lowered_text}");
        let (doc_type, conf) = if ["capital gain", "stcg", "ltcg", "zerodha", "groww", "broker", "pnl"]
            .iter()
            .any(|k| has_word(&hint, k))
        {
            ("broker_capital_gains", 0.9)
        } else if ["bank", "opening balance", "closing balance", "ifsc", "debit", "credit"]
            .iter()
            .any(|k| has_word(&hint, k))
        {
            ("bank_statement", 0.9)
        } else {
            ("general", 0.5)
        };
        return finalize(doc_type, conf, "tier0_structured", declared_doc_type, garbled, vec!["Tabular MIME matched.".to_string()], false);
    }

    if matches!(
        mime,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" | "text/plain"
    ) {
        let (doc_type, conf) = if lowered_text.contains("notice") || lowered_text.contains("section 143") || lowered_text.contains("section 148") {
            ("notice", 0.82)
        } else {
            (declared_doc_type.filter(|d| !d.is_empty()).unwrap_or("general"), 0.5)
        };
        return finalize(doc_type, conf, "tier0_document", declared_doc_type, garbled, vec!["Document text MIME matched.".to_string()], false);
    }

    if mime.starts_with("image/") {
        let (doc_type, conf) = if has_word(&lowered_name, "salary") || has_word(&lowered_name, "payslip") {
            ("salary_slip", 0.7)
        } else if has_word(&lowered_name, "rent") {
            ("rent_receipt", 0.7)
        } else if has_word(&lowered_name, "form16") || has_word(&lowered_name, "form_16") {
            ("form16_part_b", 0.7)
        } else {
            ("general", 0.35)
        };
        return finalize(doc_type, conf, "tier2_ocr", declared_doc_type, garbled, vec!["Image input routed to OCR.".to_string()], false);
    }

    if mime == "application/pdf" {
        if garbled || lowered_text.trim().is_empty() {
            let reason = if garbled {
                "Garbled PDF text layer; routing to OCR."
            } else {
                "No text layer; routing to OCR."
            };
            return finalize(
                declared_doc_type.filter(|d| !d.is_empty()).unwrap_or("general"),
                0.4,
                "tier2_ocr",
                declared_doc_type,
                garbled,
                vec![reason.to_string()],
                true,
            );
        }

        if has_word(&lowered_text, "form no. 16")
            || has_word(&lowered_text, "form 16")
            || lowered_text.contains("certificate under section 203")
        {
            let doc_type = if has_word(&lowered_text, "part a") && !has_word(&lowered_text, "part b") {
                "form16_part_a"
            } else {
                "form16_part_b"
            };
            return finalize(doc_type, 0.95, "tier1_digital_pdf", declared_doc_type, garbled, vec!["Form 16 keywords matched.".to_string()], false);
        }
        if lowered_text.contains("consolidated account statement") || has_word(&lowered_text, "cams") || has_word(&lowered_text, "kfintech") {
            return finalize("mutual_fund_cas", 0.93, "tier1_digital_pdf", declared_doc_type, garbled, vec!["MF CAS keywords matched.".to_string()], false);
        }
        if ["opening balance", "closing balance", "statement of account"].iter().any(|k| lowered_text.contains(k)) {
            return finalize("bank_statement", 0.9, "tier1_digital_pdf", declared_doc_type, garbled, vec!["Bank statement keywords matched.".to_string()], false);
        }
        if ["salary slip", "payslip", "net pay", "basic salary"].iter().any(|k| lowered_text.contains(k)) {
            return finalize("salary_slip", 0.88, "tier1_digital_pdf", declared_doc_type, garbled, vec!["Salary slip keywords matched.".to_string()], false);
        }
        if ["capital gains", "short term capital", "long term capital"].iter().any(|k| lowered_text.contains(k)) {
            return finalize("broker_capital_gains", 0.88, "tier1_digital_pdf", declared_doc_type, garbled, vec!["Capital gains keywords matched.".to_string()], false);
        }
        if lowered_text.contains("interest certificate") {
            return finalize("interest_certificate", 0.88, "tier1_digital_pdf", declared_doc_type, garbled, vec!["Interest certificate keywords matched.".to_string()], false);
        }
        if lowered_text.contains("itr-1") || lowered_text.contains("sahaj") {
            return finalize("itr1", 0.92, "tier1_digital_pdf", declared_doc_type, garbled, vec!["ITR-1 keywords matched.".to_string()], false);
        }
        if lowered_text.contains("itr-2") {
            return finalize("itr2", 0.92, "tier1_digital_pdf", declared_doc_type, garbled, vec!["ITR-2 keywords matched.".to_string()], false);
        }

        return finalize("general", 0.4, "tier1_digital_pdf", declared_doc_type, garbled, vec!["Digital PDF with unrecognized layout.".to_string()], true);
    }

    finalize("general", 0.2, "tier3_llm", declared_doc_type, garbled, vec!["Unsupported or unknown MIME.".to_string()], true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_aadhaar_blocked() {
        let res = classify_document("image/png", b"", "scan.png", "Unique Identification Authority of India", None);
        assert!(res.is_aadhaar_card);
        assert_eq!(res.route_tier, "quarantine_aadhaar");
    }

    #[test]
    fn test_garbled_detection() {
        assert!(is_garbled_text("(cid:12)(cid:14)(cid:19) abc"));
        assert!(!is_garbled_text("Normal Form 16 text"));
    }
}
