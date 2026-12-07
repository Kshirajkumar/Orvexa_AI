function isGeminiDocumentProcessingApproved(env = process.env) {
  return env.GEMINI_DOCUMENT_PROCESSING_APPROVED === 'true';
}

module.exports = { isGeminiDocumentProcessingApproved };
