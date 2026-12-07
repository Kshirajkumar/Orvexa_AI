const assert = require('node:assert/strict');
const test = require('node:test');
const { buildReviewedExtractionArtifactPayload } = require('../lib/reviewedExtractionArtifact');

test('builds a common reviewed JSON artifact with canonical fields and per-field provenance', () => {
  const payload = buildReviewedExtractionArtifactPayload({
    sourceDocument: {
      id: 'source-id',
      file_name: 'invoice.pdf',
      mime_type: 'application/pdf',
      file_sha256: 'source-hash',
      category: 'GST',
    },
    artifact: {
      reviewed_at: '2026-02-14T10:00:00.000Z',
      reviewed_by: 'reviewer-id',
      reviewed_data: { invoice_number: 'INV-9' },
    },
    versionNumber: 3,
    versionEnvelope: {
      schema_version: 'gst-v1',
      fields: { invoice_number: { raw_label: 'Bill Ref.', raw_text: 'Bill Ref. INV-9', page: 1 } },
      warnings: [],
      overall_score: { review_score: 0.8 },
    },
  });

  assert.equal(payload.artifactType, 'orvexa.reviewed-extraction');
  assert.equal(payload.sourceDocument.id, 'source-id');
  assert.equal(payload.extraction.versionNumber, 3);
  assert.equal(payload.extraction.fields.invoice_number.raw_label, 'Bill Ref.');
  assert.deepEqual(payload.data, { invoice_number: 'INV-9' });
  assert.equal(payload.review.status, 'approved');
});

test('rejects reviewed artifacts without extraction-version provenance', () => {
  assert.throws(
    () => buildReviewedExtractionArtifactPayload({
      sourceDocument: { category: 'GST' },
      artifact: { reviewed_data: {} },
      versionNumber: 1,
      versionEnvelope: null,
    }),
    (error) => error.status === 409,
  );
});
