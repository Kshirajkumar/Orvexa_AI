const {
  isOwnedDocumentObject,
  saveGeneratedDocument,
  sha256,
} = require('./documentStorage');
const { supabase } = require('../db/supabase');

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function buildReviewedExtractionArtifactPayload({ sourceDocument, artifact, versionNumber, versionEnvelope }) {
  if (!isRecord(versionEnvelope)
    || typeof versionEnvelope.schema_version !== 'string'
    || !isRecord(versionEnvelope.fields)) {
    const error = new Error('The approved extraction version is missing its structured fields and provenance.');
    error.status = 409;
    throw error;
  }
  return {
    artifactType: 'orvexa.reviewed-extraction',
    artifactVersion: 1,
    jurisdiction: 'IN',
    sourceDocument: {
      id: sourceDocument.id,
      fileName: sourceDocument.file_name,
      mimeType: sourceDocument.mime_type,
      sha256: sourceDocument.file_sha256,
    },
    extraction: {
      category: sourceDocument.category,
      versionNumber,
      schemaVersion: versionEnvelope.schema_version,
      fields: versionEnvelope.fields,
      warnings: Array.isArray(versionEnvelope?.warnings) ? versionEnvelope.warnings : [],
      scores: isRecord(versionEnvelope?.overall_score) ? versionEnvelope.overall_score : null,
    },
    review: {
      status: 'approved',
      reviewedAt: artifact.reviewed_at,
      reviewedBy: artifact.reviewed_by,
    },
    data: artifact.reviewed_data,
  };
}

async function saveReviewedExtractionArtifact({ userId, documentId, reviewedData, reviewedBy }) {
  if (!isRecord(reviewedData)) {
    const error = new Error('Reviewed extraction data must be a JSON object.');
    error.status = 400;
    throw error;
  }
  if (!supabase) {
    const error = new Error('Reviewed JSON artifacts require the configured private cloud storage.');
    error.status = 503;
    throw error;
  }

  const { data: sourceDocument, error: documentError } = await supabase.from('documents_metadata')
    .select('id, client_id, client_name, file_name, file_sha256, mime_type, category, assessment_year, current_extraction_version, approved_extraction_version, status, deletion_requested_at')
    .eq('id', documentId)
    .is('deletion_requested_at', null)
    .maybeSingle();
  if (documentError) throw documentError;
  if (!sourceDocument || sourceDocument.status !== 'Verified' || sourceDocument.category === 'Extracted') {
    const error = new Error('The approved source document is not available for a reviewed JSON artifact.');
    error.status = 409;
    throw error;
  }

  const { data: latestVersion, error: versionError } = await supabase.from('extraction_versions')
    .select('version_number, data')
    .eq('document_id', documentId)
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (versionError) throw versionError;
  const versionNumber = Number(sourceDocument.approved_extraction_version
    || sourceDocument.current_extraction_version
    || latestVersion?.version_number
    || 1);
  let versionEnvelope = latestVersion?.version_number === versionNumber ? latestVersion.data : null;
  if (!isRecord(versionEnvelope)) {
    const { data: approvedVersion, error: approvedVersionError } = await supabase.from('extraction_versions')
      .select('data')
      .eq('document_id', documentId)
      .eq('version_number', versionNumber)
      .maybeSingle();
    if (approvedVersionError) throw approvedVersionError;
    versionEnvelope = approvedVersion?.data || null;
  }
  if (!isRecord(versionEnvelope) || !isRecord(versionEnvelope.fields)) {
    const error = new Error('The approved extraction version is missing. Re-run extraction before approving this document.');
    error.status = 409;
    throw error;
  }
  const { data: artifact, error: beginError } = await supabase.rpc('begin_reviewed_extraction_artifact', {
    p_user_id: userId,
    p_document_id: documentId,
    p_version_number: versionNumber,
    p_category: sourceDocument.category,
    p_reviewed_data: reviewedData,
    p_reviewed_by: reviewedBy || userId,
  });
  if (beginError) {
    const error = new Error(beginError.message || 'The reviewed JSON artifact reservation could not be created.');
    error.status = beginError.code === 'P0002' ? 404 : beginError.code === '22023' ? 409 : 503;
    error.cause = beginError;
    throw error;
  }
  if (!artifact) throw new Error('The reviewed JSON artifact reservation was not returned.');

  const content = Buffer.from(JSON.stringify(buildReviewedExtractionArtifactPayload({
    sourceDocument,
    artifact,
    versionNumber,
    versionEnvelope,
  }), null, 2), 'utf8');
  const contentHash = sha256(content);

  const { data: existingDocument, error: existingError } = await supabase.from('documents_metadata')
    .select('id, client_id, category, file_sha256, storage_bucket, storage_object_path, created_at')
    .eq('id', artifact.artifact_document_id)
    .maybeSingle();
  if (existingError) throw existingError;

  if (existingDocument) {
    if (existingDocument.client_id !== sourceDocument.client_id
      || existingDocument.category !== 'Extracted'
      || existingDocument.file_sha256 !== contentHash
      || !isOwnedDocumentObject({
        bucket: existingDocument.storage_bucket,
        objectKey: existingDocument.storage_object_path,
        userId,
        clientId: sourceDocument.client_id,
        documentId: artifact.artifact_document_id,
      })) {
      const error = new Error('An existing file conflicts with this immutable reviewed JSON artifact.');
      error.status = 409;
      throw error;
    }
  } else {
    await saveGeneratedDocument({
      userId,
      clientId: sourceDocument.client_id,
      clientName: sourceDocument.client_name,
      fileName: `reviewed-extraction-${sourceDocument.id}-v${versionNumber}.json`,
      category: 'Extracted',
      content,
      mimeType: 'application/json',
      assessmentYear: sourceDocument.assessment_year,
      documentId: artifact.artifact_document_id,
      createdAt: artifact.reviewed_at,
      status: 'Verified',
    });
  }

  const { data: completed, error: completionError } = await supabase.rpc('complete_reviewed_extraction_artifact', {
    p_user_id: userId,
    p_artifact_id: artifact.id,
    p_content_sha256: contentHash,
  });
  if (completionError) {
    const error = new Error(completionError.message || 'The private JSON artifact was saved but could not be finalized.');
    error.status = 503;
    error.cause = completionError;
    throw error;
  }
  return {
    id: completed.artifact_document_id,
    sourceDocumentId: completed.source_document_id,
    versionNumber: completed.extraction_version_number,
    sha256: completed.content_sha256,
  };
}

module.exports = { buildReviewedExtractionArtifactPayload, saveReviewedExtractionArtifact };
