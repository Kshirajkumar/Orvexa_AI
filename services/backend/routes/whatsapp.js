/**
 * Orvexa — WhatsApp Automation Routes
 *
 * Flow:
 *  1. Client sends text or media metadata on WhatsApp
 *  2. WhatsApp Cloud API fires a webhook POST to this server
 *  3. Server matches sender phone to a client record in Supabase
 *  4. Media is not downloaded or stored; the client is directed to the secure upload portal
 *  5. Auto-replies to the client with a privacy notice
 *  6. Message log is saved to Supabase whatsapp_messages table
 *  7. CA sees the new message and document in the React Desktop App
 */

const express = require('express');
const router = express.Router();
const { ASSESSMENT_YEAR } = require('../lib/filingWorkflow');
const { supabase, isConnected } = require('../db/supabase');
const { requireAuth } = require('../middleware/requireAuth');
const { getOwnedClientIds } = require('../lib/ownership');
const { getSupabaseConfigurationMessage } = require('../lib/supabaseErrors');
const { verifyWhatsAppWebhookSignature } = require('../lib/whatsappWebhookSecurity');
const { isoDateTimeOffset } = require('../lib/dateDefaults');
const { findUniquePhoneMatch, normalizeWhatsAppDigits } = require('../lib/whatsappMatching');
const { consume } = require('../lib/rateLimiter');

const WA_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
const WA_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const WA_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const WA_APP_SECRET = process.env.WHATSAPP_APP_SECRET;

// --- In-Memory Fallback ---
let fallbackMessages = [
  {
    id: 'msg-001',
    client_id: '11111111-1111-1111-1111-111111111111',
    sender_phone: '+919820011223', sender_name: 'Reliable Motors Accounts',
    direction: 'inbound', message_type: 'document',
    body: 'Hi CA Sir, please find September GST invoice attached.',
    status: 'processed',
    created_at: isoDateTimeOffset(-52, 2)
  },
  {
    id: 'msg-002',
    client_id: '11111111-1111-1111-1111-111111111111',
    sender_phone: 'Orvexa Bot', sender_name: 'Orvexa Assistant',
    direction: 'outbound', message_type: 'text',
    body: 'Please upload sensitive documents through your secure client portal.',
    status: 'sent', created_at: isoDateTimeOffset(-52, 2)
  },
  {
    id: 'msg-003',
    client_id: '22222222-2222-2222-2222-222222222222',
    sender_phone: '+919930044556', sender_name: 'Dr. Ananya Roy',
    direction: 'inbound', message_type: 'text',
    body: 'Hello, can you tell me the last date for ITR filing?',
    status: 'received', created_at: isoDateTimeOffset(-51, 3)
  },
  {
    id: 'msg-004',
    client_id: '22222222-2222-2222-2222-222222222222',
    sender_phone: 'Orvexa Bot', sender_name: 'Orvexa Assistant',
    direction: 'outbound', message_type: 'text',
    body: `📅 The due date for ITR-3 filing for AY ${ASSESSMENT_YEAR} is configured in the practice deadline. Please ensure all documents are submitted before the configured deadline. Need help?`,
    status: 'sent', created_at: isoDateTimeOffset(-51, 3)
  }
];

// GET /api/v1/whatsapp/status — Check WhatsApp Cloud API configuration
router.get('/status', requireAuth, async (_req, res) => {
  try {
    const configured = Boolean(WA_ACCESS_TOKEN && WA_PHONE_NUMBER_ID && !WA_ACCESS_TOKEN.includes('your_'));
    if (!configured) {
      return res.json({
        success: true,
        connected: false,
        configured: false,
        message: 'WhatsApp Cloud API credentials (WHATSAPP_ACCESS_TOKEN & WHATSAPP_PHONE_NUMBER_ID) are not configured in your backend environment.'
      });
    }
    return res.json({
      success: true,
      connected: true,
      configured: true,
      phoneNumberId: WA_PHONE_NUMBER_ID
    });
  } catch (err) {
    return res.status(500).json({ success: false, connected: false, message: 'WhatsApp status could not be checked.' });
  }
});

// GET /api/v1/whatsapp/messages — List all WhatsApp messages
router.get('/messages', requireAuth, async (req, res) => {
  try {
    const requestedLimit = Number.parseInt(String(req.query.limit || '100'), 10);
    const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
    let cursor = null;
    if (req.query.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
        if (typeof decoded?.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(decoded.createdAt)
          || !Number.isFinite(Date.parse(decoded.createdAt))
          || typeof decoded?.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decoded.id)) throw new Error('invalid cursor');
        cursor = decoded;
      } catch {
        return res.status(400).json({ success: false, message: 'WhatsApp message cursor is invalid.' });
      }
    }
    if (isConnected) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      if (ownedClientIds.length === 0) {
        return res.json({ success: true, count: 0, source: 'supabase', data: [], nextCursor: null });
      }
      let query = supabase.from('whatsapp_messages').select('id,user_id,client_id,wa_message_id,direction,from_phone,to_phone,message_type,content,media_vault_path,status,received_at').in('client_id', ownedClientIds)
        .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit + 1);
      if (req.query.clientId) query = query.eq('client_id', req.query.clientId);
      if (cursor) query = query.or(`created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`);
      const { data, error } = await query;
      if (error) throw error;
      const hasMore = data.length > limit;
      const page = data.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ createdAt: last.created_at, id: last.id })).toString('base64url') : null;
      return res.json({ success: true, count: page.length, source: 'supabase', data: page, nextCursor });
    }
    let msgs = fallbackMessages;
    if (req.query.clientId) msgs = msgs.filter(m => m.client_id === req.query.clientId);
    msgs = msgs.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (cursor) msgs = msgs.filter((message) => message.created_at < cursor.createdAt || (message.created_at === cursor.createdAt && message.id < cursor.id));
    const page = msgs.slice(0, limit);
    const nextCursor = msgs.length > limit && page.length
      ? Buffer.from(JSON.stringify({ createdAt: page[page.length - 1].created_at, id: page[page.length - 1].id })).toString('base64url')
      : null;
    res.json({ success: true, count: page.length, source: 'demo', data: page, nextCursor });
  } catch (err) {
    console.error('[WhatsApp] Could not list messages:', err.message);
    const configMessage = getSupabaseConfigurationMessage(err, 'WhatsApp messages');
    if (configMessage) {
      return res.status(503).json({ success: false, message: configMessage });
    }
    res.status(500).json({ success: false, message: 'WhatsApp messages could not be loaded.' });
  }
});

/**
 * GET /api/v1/whatsapp/webhook — Verification handshake with Meta/WhatsApp
 * Meta calls this when you first register your webhook URL
 */
router.get('/webhook', (req, res) => {
  if (!WA_VERIFY_TOKEN) {
    return res.status(503).json({ success: false, message: 'WhatsApp webhook verification is not configured.' });
  }
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === WA_VERIFY_TOKEN && typeof challenge === 'string') {
    console.log('[WhatsApp] ✅ Webhook verified by Meta');
    return res.type('text/plain').status(200).send(challenge);
  }
  console.warn('[WhatsApp] ❌ Webhook verification failed');
  res.status(403).json({ error: 'Verification failed' });
});

/**
 * POST /api/v1/whatsapp/webhook — Receive incoming messages from WhatsApp Cloud API
 * This is the main entry point for all client messages
 */
router.post('/webhook', async (req, res) => {
  if (!WA_APP_SECRET) {
    return res.status(503).json({ success: false, message: 'WhatsApp webhook signature verification is not configured.' });
  }
  if (!verifyWhatsAppWebhookSignature(req.rawBody, req.get('X-Hub-Signature-256'), WA_APP_SECRET)) {
    return res.status(401).json({ success: false, message: 'WhatsApp webhook signature is invalid.' });
  }

  // Always acknowledge immediately (WhatsApp requires < 5 second response)
  res.status(200).json({ status: 'received' });

  try {
    const body = req.body;
    if (!Array.isArray(body?.entry)) return;

    for (const entry of body.entry) {
      for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
        const msgData = change?.value || {};
        const messages = Array.isArray(msgData.messages) ? msgData.messages : [];
        const contacts = Array.isArray(msgData.contacts) ? msgData.contacts : [];

        for (const msg of messages) {
          try {
            const senderPhone = typeof msg?.from === 'string' ? msg.from : '';
            if (!senderPhone || typeof msg?.id !== 'string') continue;
            const senderName = contacts.find(c => c.wa_id === senderPhone)?.profile?.name || senderPhone;
            const msgType = msg.type;

            let bodyText = '';
            let mediaType = 'text';
            if (msg.type === 'text') bodyText = msg.text?.body || '';
            if (msg.type === 'document') { mediaType = 'document'; bodyText = msg.document?.filename || 'Document'; }
            if (msg.type === 'image') { mediaType = 'image'; bodyText = msg.image?.caption || 'Image'; }

            let clientId = null;
            let clientName = null;
            const senderDigits = normalizeWhatsAppDigits(senderPhone);
            if (isConnected && senderDigits) {
              const { data: digitMatches, error: digitError } = await supabase
                .from('clients')
                .select('id, name')
                .eq('phone_digits', senderDigits)
                .is('deletion_requested_at', null)
                .limit(2);
              if (!digitError) {
                if (Array.isArray(digitMatches) && digitMatches.length === 1) {
                  clientId = digitMatches[0].id;
                  clientName = digitMatches[0].name;
                }
              } else if (digitError.code === '42703' || digitError.code === 'PGRST204') {
                // Fallback if phone_digits migration has not been applied yet.
                const { data: clients, error: clientError } = await supabase
                  .from('clients')
                  .select('id, name, phone')
                  .is('deletion_requested_at', null);
                if (clientError) throw clientError;
                const matched = findUniquePhoneMatch(clients, senderPhone);
                if (matched) {
                  clientId = matched.id;
                  clientName = matched.name;
                }
              } else {
                throw digitError;
              }
            }

            const inboundLog = {
              client_id: clientId,
              sender_phone: senderPhone,
              sender_name: senderName,
              direction: 'inbound',
              message_type: mediaType,
              body: bodyText,
              wa_message_id: msg.id,
              status: 'received'
            };
            let insertedInbound = true;
            if (isConnected) {
              const { data: saved, error: logError } = await supabase
                .from('whatsapp_messages')
                .upsert([inboundLog], { onConflict: 'wa_message_id', ignoreDuplicates: true })
                .select('id');
              if (logError && logError.code !== '23505') throw logError;
              insertedInbound = !logError && (!Array.isArray(saved) || saved.length > 0);
            }
            if (!insertedInbound) continue;

            let shouldReply = true;
            if (isConnected && senderDigits) {
              try {
                const replyLimit = await consume(`whatsapp:autoreply:${senderDigits}`, 1, 86400);
                shouldReply = replyLimit.allowed;
              } catch {
                // Fail open on rate limiter unavailability so inbound messages still get acknowledged once.
                shouldReply = true;
              }
            }

            if (shouldReply) {
              const replyText = buildAutoReply(msgType, bodyText, clientName);
              await sendWhatsAppMessage(senderPhone, replyText);

              if (isConnected) {
                await supabase.from('whatsapp_messages').insert([{
                  client_id: clientId,
                  sender_phone: 'Orvexa Bot',
                  sender_name: 'Orvexa Assistant',
                  direction: 'outbound',
                  message_type: 'text',
                  body: replyText,
                  status: 'sent'
                }]);
              }
            }
          } catch (messageError) {
            console.error('[WhatsApp] Inbound message failed:', messageError.message);
          }
        }
      }
    }
  } catch (err) {
    console.error('[WhatsApp] Webhook processing failed:', err.message);
  }
});

/**
 * POST /api/v1/whatsapp/send — Send a manual message from CA to client
 */
router.post('/send', requireAuth, async (req, res) => {
  try {
    const { toPhone, message, clientId } = req.body || {};
    const normalizedPhone = normalizeWhatsAppPhone(toPhone);
    if (!normalizedPhone || typeof message !== 'string' || !message.trim() || message.length > 4096) {
      return res.status(400).json({ success: false, message: 'A valid recipient phone number and a message of 1–4,096 characters are required.' });
    }
    if (!clientId) {
      return res.status(400).json({ success: false, message: 'clientId is required to send a message to an owned client.' });
    }

    const configured = Boolean(WA_ACCESS_TOKEN && WA_PHONE_NUMBER_ID && !WA_ACCESS_TOKEN.includes('your_'));
    if (!configured) {
      return res.status(503).json({
        success: false,
        message: 'WhatsApp Business API is not configured on this server. Please configure WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID in backend .env to send real WhatsApp messages.'
      });
    }

    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Client ownership could not be verified because the database is unavailable.' });
    }
    const { data: client, error: clientError } = await supabase.from('clients')
      .select('id, phone')
      .eq('id', clientId)
      .eq('user_id', req.user.id)
      .is('deletion_requested_at', null)
      .maybeSingle();
    if (clientError) throw clientError;
    if (!client) {
      return res.status(404).json({ success: false, message: 'Client not found.' });
    }
    if (normalizeWhatsAppPhone(client.phone) !== normalizedPhone) {
      return res.status(400).json({ success: false, message: 'The recipient phone number must match the selected client record.' });
    }

    await sendWhatsAppMessage(normalizedPhone, message.trim());

    try {
      const { error: logError } = await supabase.from('whatsapp_messages').insert([{
        client_id: clientId, sender_phone: 'CA Manual',
        direction: 'outbound', message_type: 'text', body: message.trim(), status: 'sent'
      }]);
      if (logError) throw logError;
    } catch (logError) {
      console.error('[WhatsApp] Message sent, but its activity record could not be saved:', logError.message);
      return res.status(202).json({
        success: true,
        message: 'Message was sent, but its activity record could not be saved.'
      });
    }

    res.json({ success: true, message: 'Message sent successfully' });
  } catch (err) {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 502;
    console.error('[WhatsApp] Manual send failed:', err.message);
    res.status(status).json({ success: false, message: status >= 500 ? 'The WhatsApp message could not be sent.' : err.message });
  }
});

// --- Helpers ---

function normalizeWhatsAppPhone(phone) {
  if (typeof phone !== 'string' || !/^[+()\d.\-\s]+$/.test(phone)) return '';
  const digits = String(phone || '').replace(/\D/g, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : '';
}

function buildAutoReply(msgType, bodyText, clientName) {
  const greeting = clientName ? `Hello ${clientName}! ` : 'Hello! ';

  if (msgType === 'document' || msgType === 'image') {
    return `${greeting}✅ We've received your document safely! It has been stored in your secure Client Vault and sent to our AI system for processing. Your CA will verify and confirm soon. 🙏`;
  }

  const lowerBody = bodyText.toLowerCase();
  if (lowerBody.includes('deadline') || lowerBody.includes('due date') || lowerBody.includes('last date')) {
    return `${greeting}📅 Please check with your CA for deadlines that apply to your filing scheme and assessment year.`;
  }
  if (lowerBody.includes('invoice') || lowerBody.includes('gst') || lowerBody.includes('bill')) {
    return `${greeting}📄 Please attach your invoice/bill image or PDF and we'll process it for you right away!`;
  }

  return `${greeting}Thank you for contacting Orvexa. Your message has been received and your CA will respond shortly. For urgent matters, please call directly. 🙏`;
}

async function sendWhatsAppMessage(toPhone, text) {
  if (!WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID || WA_ACCESS_TOKEN.includes('your_')) {
    const error = new Error('WhatsApp Business API is not configured.');
    error.status = 503;
    throw error;
  }
  try {
    const { fetchWithRetry } = require('../lib/providerRequest');
    const graphVersion = process.env.WHATSAPP_GRAPH_API_VERSION || 'v22.0';
    const response = await fetchWithRetry(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(WA_PHONE_NUMBER_ID)}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: toPhone, type: 'text', text: { body: text } })
      },
      { timeoutMs: 15_000 }
    );
    if (!response.ok) {
      const error = new Error(`WhatsApp rejected the message (HTTP ${response.status}).`);
      error.status = 502;
      throw error;
    }
  } catch (err) {
    if (!err.status) err.status = 502;
    throw err;
  }
}

module.exports = router;
