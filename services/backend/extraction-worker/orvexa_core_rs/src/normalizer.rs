use chrono::NaiveDate;
use once_cell::sync::Lazy;
use regex::Regex;

static CURRENCY_PREFIX_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:\u{20b9}|\u{00e2}\u{201a}\u{00b9}|rs\.?|inr)[ \t]*").unwrap()
});
static PAREN_NEG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\(\s*([^)]+?)\s*\)$").unwrap());
static CR_DR_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(.+?)\s*\b(CR|DR)\b\.?$").unwrap());
static NUMBER_BODY_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[+-]?\d[\d,]*(?:\.\d+)?$").unwrap());
static FY_AY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(\d{4})-(\d{2})$").unwrap());
static SLASH_DATE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$").unwrap());
static ISO_DATE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(\d{4})-(\d{2})-(\d{2})$").unwrap());

#[derive(Debug, Clone, PartialEq)]
pub struct NormalizedAmount {
    pub value: Option<f64>,
    pub raw_value: String,
    pub is_valid: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedDate {
    pub iso_date: Option<String>,
    pub raw_value: String,
    pub ambiguous: bool,
    pub in_fy: Option<bool>,
    pub reason: Option<String>,
}

pub fn normalize_indian_amount(raw: Option<&str>, dr_is_negative: bool) -> NormalizedAmount {
    let Some(raw_str) = raw else {
        return NormalizedAmount {
            value: None,
            raw_value: String::new(),
            is_valid: false,
            reason: Some("Missing amount".to_string()),
        };
    };
    let text = raw_str.trim().to_string();
    if text.is_empty() {
        return NormalizedAmount {
            value: None,
            raw_value: text,
            is_valid: false,
            reason: Some("Empty amount".to_string()),
        };
    }

    let mut cleaned = CURRENCY_PREFIX_RE.replace(&text, "").trim().to_string();
    let mut sign = 1.0_f64;

    if let Some(caps) = PAREN_NEG_RE.captures(&cleaned) {
        sign = -1.0;
        cleaned = caps[1].trim().to_string();
    }
    if let Some(caps) = CR_DR_RE.captures(&cleaned) {
        let amount = caps[1].trim().to_string();
        let suffix = caps[2].to_uppercase();
        cleaned = amount;
        if suffix == "DR" && dr_is_negative {
            sign = -1.0;
        } else if suffix == "CR" && !dr_is_negative {
            sign = -1.0;
        }
    }

    let compact = cleaned.replace(' ', "");
    if !NUMBER_BODY_RE.is_match(&compact) {
        return NormalizedAmount {
            value: None,
            raw_value: text.clone(),
            is_valid: false,
            reason: Some(format!("Unrecognized amount format: {text}")),
        };
    }

    let numeric_str = compact.replace(',', "");
    let Ok(val) = numeric_str.parse::<f64>() else {
        return NormalizedAmount {
            value: None,
            raw_value: text.clone(),
            is_valid: false,
            reason: Some(format!("Invalid float: {text}")),
        };
    };

    if val < 0.0 && sign < 0.0 {
        return NormalizedAmount {
            value: None,
            raw_value: text.clone(),
            is_valid: false,
            reason: Some(format!("Conflicting negative markers: {text}")),
        };
    }

    let result = ((if sign < 0.0 { -val } else { val }) * 100.0).round() / 100.0;
    NormalizedAmount {
        value: Some(result),
        raw_value: text,
        is_valid: true,
        reason: None,
    }
}

pub fn fy_to_ay(fy: &str) -> Result<String, String> {
    let trimmed = fy.trim();
    let caps = FY_AY_RE
        .captures(trimmed)
        .ok_or_else(|| format!("Invalid FY format: {fy}"))?;
    let start_year: i32 = caps[1].parse().map_err(|_| format!("Invalid FY: {fy}"))?;
    let end_short: i32 = caps[2].parse().map_err(|_| format!("Invalid FY: {fy}"))?;
    if (start_year + 1) % 100 != end_short {
        return Err(format!("Inconsistent FY range: {fy}"));
    }
    let ay_start = start_year + 1;
    let ay_end = (ay_start + 1) % 100;
    Ok(format!("{ay_start}-{ay_end:02}"))
}

pub fn fy_bounds(fy: &str) -> Result<(NaiveDate, NaiveDate), String> {
    let trimmed = fy.trim();
    let caps = FY_AY_RE
        .captures(trimmed)
        .ok_or_else(|| format!("Invalid FY format: {fy}"))?;
    let start_year: i32 = caps[1].parse().map_err(|_| format!("Invalid FY: {fy}"))?;
    let start = NaiveDate::from_ymd_opt(start_year, 4, 1).ok_or("Invalid FY start")?;
    let end = NaiveDate::from_ymd_opt(start_year + 1, 3, 31).ok_or("Invalid FY end")?;
    Ok((start, end))
}

fn check_fy(parsed: NaiveDate, raw: String, fy: Option<&str>) -> Result<NormalizedDate, String> {
    let in_fy = match fy {
        Some(f) if !f.trim().is_empty() => {
            let (start, end) = fy_bounds(f)?;
            Some(parsed >= start && parsed <= end)
        }
        _ => None,
    };
    Ok(NormalizedDate {
        iso_date: Some(parsed.format("%Y-%m-%d").to_string()),
        raw_value: raw,
        ambiguous: false,
        in_fy,
        reason: None,
    })
}

pub fn normalize_indian_date(
    raw: &str,
    fy: Option<&str>,
    prefer_day_first: Option<bool>,
) -> Result<NormalizedDate, String> {
    let text = raw.trim().to_string();
    if text.is_empty() {
        return Ok(NormalizedDate {
            iso_date: None,
            raw_value: text,
            ambiguous: false,
            in_fy: None,
            reason: Some("Empty date".to_string()),
        });
    }

    if let Some(caps) = ISO_DATE_RE.captures(&text) {
        let y: i32 = caps[1].parse().unwrap_or(0);
        let m: u32 = caps[2].parse().unwrap_or(0);
        let d: u32 = caps[3].parse().unwrap_or(0);
        return match NaiveDate::from_ymd_opt(y, m, d) {
            Some(parsed) => check_fy(parsed, text, fy),
            None => Ok(NormalizedDate {
                iso_date: None,
                raw_value: text,
                ambiguous: false,
                in_fy: None,
                reason: Some("Invalid calendar date".to_string()),
            }),
        };
    }

    let Some(caps) = SLASH_DATE_RE.captures(&text) else {
        return Ok(NormalizedDate {
            iso_date: None,
            raw_value: text,
            ambiguous: false,
            in_fy: None,
            reason: Some("Unrecognized date format".to_string()),
        });
    };

    let first: u32 = caps[1].parse().unwrap_or(0);
    let second: u32 = caps[2].parse().unwrap_or(0);
    let year: i32 = caps[3].parse().unwrap_or(0);

    let dmy = NaiveDate::from_ymd_opt(year, second, first);
    let mdy = NaiveDate::from_ymd_opt(year, first, second);

    match (dmy, mdy) {
        (Some(d), None) => check_fy(d, text, fy),
        (None, Some(m)) => check_fy(m, text, fy),
        (None, None) => Ok(NormalizedDate {
            iso_date: None,
            raw_value: text,
            ambiguous: false,
            in_fy: None,
            reason: Some("Invalid calendar date".to_string()),
        }),
        (Some(d), Some(m)) => {
            if d == m || prefer_day_first == Some(true) {
                return check_fy(d, text, fy);
            }
            if prefer_day_first == Some(false) {
                return check_fy(m, text, fy);
            }
            if let Some(f) = fy.filter(|s| !s.trim().is_empty()) {
                let (start, end) = fy_bounds(f)?;
                let d_in = d >= start && d <= end;
                let m_in = m >= start && m <= end;
                if d_in && !m_in {
                    return check_fy(d, text, fy);
                }
                if m_in && !d_in {
                    return check_fy(m, text, fy);
                }
            }
            Ok(NormalizedDate {
                iso_date: None,
                raw_value: text,
                ambiguous: true,
                in_fy: None,
                reason: Some(
                    "Ambiguous dd/mm vs mm/dd date; requires period context or human review."
                        .to_string(),
                ),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_indian_amounts() {
        assert_eq!(
            normalize_indian_amount(Some("₹1,25,000.50"), true).value,
            Some(125000.5)
        );
        assert_eq!(
            normalize_indian_amount(Some("(5,000.00)"), true).value,
            Some(-5000.0)
        );
        assert_eq!(
            normalize_indian_amount(Some("1200 DR"), true).value,
            Some(-1200.0)
        );
        assert_eq!(
            normalize_indian_amount(Some("1200 CR"), true).value,
            Some(1200.0)
        );
        assert_eq!(
            normalize_indian_amount(Some("1200 CR"), false).value,
            Some(-1200.0)
        );
    }

    #[test]
    fn test_ambiguous_date_disambiguated_by_fy() {
        let res = normalize_indian_date("15/05/2025", Some("2025-26"), None).unwrap();
        assert_eq!(res.iso_date.as_deref(), Some("2025-05-15"));
        assert_eq!(res.in_fy, Some(true));
    }
}
