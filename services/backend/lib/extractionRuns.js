const { supabase } = require('../db/supabase');

function trimText(value, max = 500) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function getConfiguredGeminiUsageCost(inputTokens, outputTokens, env = process.env) {
  const hasConfiguredRate = value => typeof value === 'number'
    || (typeof value === 'string' && value.trim().length > 0);
  if (!hasConfiguredRate(env.GEMINI_INPUT_COST_PER_MILLION_USD)
    || !hasConfiguredRate(env.GEMINI_OUTPUT_COST_PER_MILLION_USD)) {
    return { costUsd: 0, costSource: 'unknown' };
  }
  const inputRate = Number(env.GEMINI_INPUT_COST_PER_MILLION_USD);
  const outputRate = Number(env.GEMINI_OUTPUT_COST_PER_MILLION_USD);
  if (!Number.isFinite(inputRate) || inputRate < 0 || !Number.isFinite(outputRate) || outputRate < 0) {
    return { costUsd: 0, costSource: 'unknown' };
  }
  const safeInputTokens = Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : 0;
  const safeOutputTokens = Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? outputTokens : 0;
  return {
    costUsd: (safeInputTokens * inputRate + safeOutputTokens * outputRate) / 1_000_000,
    costSource: 'configured_rate',
  };
}

async function startExtractionRun({ userId, document, provider, model, schemaVersion, usageSource = 'unknown', supabaseClient = supabase }) {
  if (!supabaseClient || !document?.id || !document?.client_id) return null;
  const { data, error } = await supabaseClient.from('extraction_runs').insert([{
    user_id: userId,
    client_id: document.client_id,
    document_id: document.id,
    provider,
    model: trimText(model, 200),
    schema_version: trimText(schemaVersion, 100) || 'general-v1',
    usage_source: usageSource,
    status: 'processing',
  }]).select('id').single();
  if (error) {
    console.error(
      `[Extraction] Could not create durable extraction run (doc=${document.id}, provider=${provider}, code=${error.code || 'unknown'}): ${error.message}`,
    );
    return null;
  }
  return data?.id || null;
}

async function finishExtractionRun(runId, { status, inputTokens = 0, outputTokens = 0, costUsd = 0, costSource = 'unknown', durationMs = null, providerRequestId = null, errorCode = null, errorMessage = null, supabaseClient = supabase }) {
  if (!supabaseClient || !runId) return false;
  const { error } = await supabaseClient.from('extraction_runs').update({
    status,
    input_tokens: Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : 0,
    output_tokens: Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? outputTokens : 0,
    cost_usd: Number.isFinite(Number(costUsd)) && Number(costUsd) >= 0 ? Number(costUsd) : 0,
    cost_source: costSource === 'configured_rate' ? 'configured_rate' : 'unknown',
    duration_ms: Number.isSafeInteger(durationMs) && durationMs >= 0 ? durationMs : null,
    provider_request_id: trimText(providerRequestId, 255),
    error_code: trimText(errorCode, 100),
    error_message: trimText(errorMessage, 2000),
    finished_at: new Date().toISOString(),
  }).eq('id', runId);
  if (error) {
    console.error(
      `[Extraction] Could not finish durable extraction run (run=${runId}, status=${status}, code=${error.code || 'unknown'}): ${error.message}`,
    );
    return false;
  }
  return true;
}

module.exports = { getConfiguredGeminiUsageCost, startExtractionRun, finishExtractionRun };
