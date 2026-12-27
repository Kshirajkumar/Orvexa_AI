/**
 * TaxFlow.AI — AI Generator Routes (Notice Responses, Computation Sheets, Drafts)
 *
 * This module uses Gemini AI to generate:
 *  1. Income Tax / GST Notice Responses (professional legal drafts)
 *  2. Tax Computation Sheets (from verified client financial data)
 *  3. Client Summary Reports
 *
 * All generated text is:
 *  - Saved as a private cloud document for the client
 *  - AI usage logged to Supabase ai_usage_log
 */

const express = require('express');
const router = express.Router();
const { supabase, isConnected } = require('../db/supabase');
const { saveGeneratedDocument } = require('../lib/documentStorage');
const { getGeminiConfig } = require('../lib/aiProvider');
const { TAXFLOW_SYSTEM_PROMPT } = require('../lib/systemPrompt');
const { assertOwnedClient } = require('../lib/ownership');
const { ASSESSMENT_YEAR } = require('../lib/filingWorkflow');

/**
 * POST /api/v1/generate/notice-response
 * Generate a professional notice response draft using Gemini AI
 * Body: { clientId, noticeText, section, assessmentYear }
 */
router.post('/notice-response', async (req, res) => {
  const startTime = Date.now();
  const { clientId, noticeText, section, assessmentYear = ASSESSMENT_YEAR } = req.body;

  if (!clientId || !noticeText) {
    return res.status(400).json({ success: false, message: 'clientId and noticeText are required' });
  }
  if (typeof noticeText !== 'string' || noticeText.trim().length > 100_000) {
    return res.status(400).json({ success: false, message: 'Notice text must be 100,000 characters or fewer.' });
  }

  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Cloud document storage is unavailable. Reconnect to Supabase and try again.' });
    }
    if (!(await assertOwnedClient(req.user.id, clientId))) {
      return res.status(404).json({ success: false, message: 'Client not found.' });
    }

    const { data: clientRecord, error: clientError } = await supabase
      .from('clients')
      .select('id, name, pan, entity_type')
      .eq('id', clientId)
      .eq('user_id', req.user.id)
      .is('deletion_requested_at', null)
      .maybeSingle();
    if (clientError) throw clientError;
    if (!clientRecord) return res.status(404).json({ success: false, message: 'Client not found.' });
    const client = clientRecord;

    let draftText = '';
    let inputTokens = 0, outputTokens = 0;
    let geminiConfig = null;
    try {
      geminiConfig = await getGeminiConfig(req.user.id);
    } catch (configError) {
      console.warn('[Generator] Gemini integration unavailable:', configError.message);
    }

    if (geminiConfig) {
      // Call Gemini AI
      const prompt = `Draft a professional, formal response letter for review in response to the following Income Tax / GST Notice.
The response should be legally sound, polite, and include placeholders for specific financial figures.

CLIENT DETAILS:
- Name: ${client.name}
- PAN: ${client.pan || 'N/A'}
- Entity Type: ${client.entity_type || 'N/A'}
- Assessment Year: ${assessmentYear}
- Section Under Notice: ${section || 'Not specified'}

NOTICE CONTENT:
${noticeText}

Draft the response letter in formal English, including:
1. Reference to the notice
2. Summary of facts
3. Legal grounds / clarifications
4. Supporting documents to be attached
5. Request to drop/reduce demand
6. Signature block`;

      const { fetchWithRetry } = require('../lib/providerRequest');
      const geminiRes = await fetchWithRetry(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiConfig.model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiConfig.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: TAXFLOW_SYSTEM_PROMPT }] },
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 3000 }
          })
        },
        { timeoutMs: 30_000 }
      );
      if (geminiRes.ok) {
        const geminiJson = await geminiRes.json();
        draftText = geminiJson.candidates?.[0]?.content?.parts?.[0]?.text || getFallbackNoticeDraft(client, section, assessmentYear);
        inputTokens = geminiJson.usageMetadata?.promptTokenCount || 0;
        outputTokens = geminiJson.usageMetadata?.candidatesTokenCount || 0;
      } else {
        draftText = getFallbackNoticeDraft(client, section, assessmentYear);
      }
    } else {
      draftText = getFallbackNoticeDraft(client, section, assessmentYear);
    }

    const duration = Date.now() - startTime;

    const savedDocument = await saveGeneratedDocument({
      userId: req.user.id,
      clientId,
      clientName: client.name,
      fileName: `notice_response_${section || '143_1'}.txt`,
      category: 'Generated',
      content: Buffer.from(draftText, 'utf8'),
      mimeType: 'text/plain',
      assessmentYear
    });

    // Log AI usage to Supabase
    {
      const { error: usageError } = await supabase.from('ai_usage_log').insert([{
        client_id: clientId, operation: 'notice_generation', model_used: geminiConfig?.model || 'database-configured',
        input_tokens: inputTokens, output_tokens: outputTokens,
        cost_usd: ((inputTokens * 0.000075 + outputTokens * 0.0003) / 1000),
        duration_ms: duration, success: true
      }]);
      if (usageError) console.warn('[Generator] Could not log AI usage:', usageError.message);
      try {
        await supabase.rpc('increment_client_ai_calls', { cid: clientId });
      } catch (rpcError) {
        console.warn('[Generate] Could not increment client AI call count:', rpcError.message);
      }
    }

    res.json({
      success: true,
      data: {
        clientId, clientName: client.name, section,
        assessmentYear,
        draftText,
        documentId: savedDocument.id,
        generatedAt: new Date().toISOString(),
        duration_ms: duration
      }
    });

  } catch (err) {
    console.error('[Generator] Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/v1/generate/computation-sheet
 * Generate a tax computation summary from client's verified extraction data
 */
router.post('/computation-sheet', async (req, res) => {
  const { clientId, assessmentYear = ASSESSMENT_YEAR } = req.body;
  if (!clientId) return res.status(400).json({ success: false, message: 'clientId is required' });

  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Cloud document storage is unavailable. Reconnect to Supabase and try again.' });
    }
    if (!(await assertOwnedClient(req.user.id, clientId))) {
      return res.status(404).json({ success: false, message: 'Client not found.' });
    }

    let clientData = { name: 'Client', pan: 'N/A' };
    let extractedDocs = [];

    {
      const { data: client, error: clientError } = await supabase.from('clients').select('id,user_id,name,pan,gstin,phone,email,entity_type,filing_type,gstin_registered,notes,filing_types,country_id,assigned_ca,filing_status,status').eq('id', clientId).eq('user_id', req.user.id).single();
      if (clientError) throw clientError;
      if (client) clientData = client;

      const { data: docs, error: docsError } = await supabase
        .from('documents_metadata')
        .select('file_name, category, extracted_data, confidence_score')
        .eq('client_id', clientId)
        .eq('status', 'Verified');
      if (docsError) throw docsError;
      if (docs) extractedDocs = docs;
    }

    const sheet = generateComputationSheet(clientData, extractedDocs, assessmentYear || ASSESSMENT_YEAR);
    const savedDocument = await saveGeneratedDocument({
      userId: req.user.id,
      clientId,
      clientName: clientData.name,
      fileName: `computation_sheet_${assessmentYear || ASSESSMENT_YEAR}.txt`,
      category: 'Generated',
      content: Buffer.from(sheet, 'utf8'),
      mimeType: 'text/plain',
      assessmentYear: assessmentYear || ASSESSMENT_YEAR
    });

    {
      const { error: usageError } = await supabase.from('ai_usage_log').insert([{
        client_id: clientId, operation: 'summary', model_used: 'template',
        success: true, duration_ms: 50
      }]);
      if (usageError) console.warn('[Generator] Could not log computation-sheet usage:', usageError.message);
    }

    res.json({ success: true, data: { clientId, clientName: clientData.name, sheet, documentId: savedDocument.id } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- Helpers ---

function getFallbackNoticeDraft(client, section, ay) {
  return `
DRAFT RESPONSE TO INCOME TAX NOTICE
Section: ${section || '143(1)'} | AY: ${ay || ASSESSMENT_YEAR}

To,
The Assessing Officer,
Income Tax Department

Subject: Response to Notice u/s ${section || '143(1)'} for AY ${ay || ASSESSMENT_YEAR} — ${client.name} (PAN: ${client.pan || 'N/A'})

Respected Sir/Madam,

This is in response to your Notice dated __________ issued under Section ${section || '143(1)'} of the Income Tax Act, 1961.

FACTS OF THE CASE:
We respectfully submit that:
1. The income/turnover reported in the ITR is accurate and supported by books of accounts.
2. Any variance highlighted in the notice is due to timing differences / accounting adjustments.
3. All income and deductions have been correctly reported as per applicable provisions.

SUPPORTING DOCUMENTS ENCLOSED:
• Audited Balance Sheet and P&L Statement
• GSTR-2B / GSTR-3B reconciliation
• Bank reconciliation statement
• Form 26AS and AIS reconciliation

In view of the above, we respectfully request your good office to drop the proposed adjustment.

Yours faithfully,
For ${client.name}
Authorized Signatory / CA Representative

[NOTE: This is an AI-generated draft. Please review and customize before submission.]
`.trim();
}

function generateComputationSheet(client, docs, ay) {
  const form16 = docs.find(d => d.category === 'Form16')?.extracted_data || {};
  const amount = (value, aliases = []) => {
    const candidate = [value, ...aliases.map(alias => form16[alias])]
      .find(item => typeof item === 'number' && Number.isFinite(item));
    return candidate === undefined ? 'Not provided' : `₹ ${candidate.toLocaleString('en-IN')}`;
  };
  const lines = [
    `TAX COMPUTATION SHEET — ${client.name} (PAN: ${client.pan || 'N/A'})`,
    `Assessment Year: ${ay}`,
    `Prepared by Orvexa — ${new Date().toLocaleDateString('en-IN')}`,
    `${'─'.repeat(60)}`,
    `INCOME DETAILS`,
    `  Gross Salary / Income:        ${amount(form16.gross_salary)}`,
    `  Less: Standard Deduction:     ${amount(form16.standard_deduction)}`,
    `  Less: HRA Exemption:          ${amount(form16.hra_exemption)}`,
    `  Net Taxable Income:           ${amount(form16.net_taxable_income, ['total_taxable_income'])}`,
    `${'─'.repeat(60)}`,
    `DEDUCTIONS (Chapter VI-A)`,
    `  Section 80C:                  ${amount(form16.section_80c, ['ded_80c'])}`,
    `  Section 80D:                  ${amount(form16.section_80d, ['ded_80d'])}`,
    `${'─'.repeat(60)}`,
    `TAX COMPUTATION`,
    `  Total TDS Deducted:           ${amount(form16.total_tds, ['tds_deducted_total'])}`,
    `${'─'.repeat(60)}`,
    `Documents verified: ${docs.length} | Generated: ${new Date().toISOString()}`
  ];
  return lines.join('\n');
}

module.exports = router;
