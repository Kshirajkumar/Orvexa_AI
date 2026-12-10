function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function hasEvidence(evidence) {
  return Boolean(evidence && (
    (typeof evidence.quote === 'string' && evidence.quote.trim())
    || Number.isInteger(evidence.page)
    || Array.isArray(evidence.bbox)
  ));
}

function candidate(value, method, evidence, confidence = null) {
  return { value, method, evidence: evidence || null, confidence };
}

/**
 * Merge deterministic and provider data without allowing provider output to
 * overwrite a disagreeing deterministic value.
 */
function fuseExtractionCandidates({
  deterministicData = {},
  deterministicEvidence = {},
  deterministicConfidence = {},
  providerData = {},
  providerEvidence = {},
  providerConfidence = {},
  blockedFields = new Set(),
}) {
  const extractedData = {};
  const fieldEvidence = {};
  const fieldConfidence = {};
  const fieldCandidates = {};
  const reviewWarnings = [];

  const fields = new Set([
    ...Object.keys(deterministicData || {}),
    ...Object.keys(providerData || {}),
  ]);

  for (const field of fields) {
    const hasDeterministic = Object.prototype.hasOwnProperty.call(deterministicData, field);
    const hasProvider = Object.prototype.hasOwnProperty.call(providerData, field);
    const deterministicCandidate = hasDeterministic
      ? candidate(field === 'official_sections' ? deterministicData[field] : deterministicData[field], 'deterministic_worker', deterministicEvidence[field], deterministicConfidence[field] ?? null)
      : null;
    const providerCandidate = hasProvider
      ? candidate(providerData[field], 'ai_provider', providerEvidence[field], providerConfidence[field] ?? null)
      : null;

    fieldCandidates[field] = [deterministicCandidate, providerCandidate].filter(Boolean);

    if (blockedFields.has(field)) {
      reviewWarnings.push({
        path: field,
        code: 'FIELD_CONFLICT',
        message: `Extraction candidates for ${field} already conflict; AI output cannot resolve the conflict automatically.`,
        status: 'conflict',
        candidates: fieldCandidates[field],
      });
      continue;
    }

    if (deterministicCandidate && providerCandidate) {
      if (!sameValue(deterministicCandidate.value, providerCandidate.value)) {
        reviewWarnings.push({
          path: field,
          code: 'FIELD_CONFLICT',
          message: `Deterministic and AI extraction disagree for ${field}; manual review is required.`,
          status: 'conflict',
          candidates: fieldCandidates[field],
        });
        continue;
      }
      extractedData[field] = deterministicCandidate.value;
      fieldEvidence[field] = deterministicCandidate.evidence || providerCandidate.evidence || null;
      fieldConfidence[field] = deterministicCandidate.confidence ?? providerCandidate.confidence ?? null;
      continue;
    }

    if (deterministicCandidate) {
      extractedData[field] = deterministicCandidate.value;
      fieldEvidence[field] = deterministicCandidate.evidence || null;
      fieldConfidence[field] = deterministicCandidate.confidence;
      continue;
    }

    if (providerCandidate && hasEvidence(providerCandidate.evidence)) {
      extractedData[field] = providerCandidate.value;
      fieldEvidence[field] = providerCandidate.evidence;
      fieldConfidence[field] = providerCandidate.confidence;
      continue;
    }

    if (providerCandidate) {
      reviewWarnings.push({
        path: field,
        code: 'AI_EVIDENCE_MISSING',
        message: `AI extraction for ${field} was not accepted because source evidence was missing.`,
        status: 'review',
      });
    }
  }

  return { extractedData, fieldEvidence, fieldConfidence, fieldCandidates, reviewWarnings };
}

module.exports = { fuseExtractionCandidates, hasEvidence };
