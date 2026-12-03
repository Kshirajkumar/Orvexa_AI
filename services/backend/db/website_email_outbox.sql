-- Server-side transactional emails for website waitlist and completed surveys.
-- Apply after website_waitlist.sql and validation_survey.sql in the same project.

BEGIN;

CREATE TABLE IF NOT EXISTS public.website_email_templates (
  template_key text PRIMARY KEY,
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200),
  html_template text NOT NULL,
  text_template text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.website_email_templates (template_key, subject, html_template, text_template)
VALUES
  (
    'waitlist_confirmation',
    'You''re on the Orvexa waitlist',
    $waitlist_html$
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <title>You're on the Orvexa waitlist</title>
  </head>
  <body style="margin:0;padding:0;background:#f3f6fb;color:#17233d;font-family:Arial,Helvetica,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f3f6fb;font-size:1px;line-height:1px;">Your Orvexa waitlist request is confirmed.</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f6fb;">
      <tr>
        <td align="center" style="padding:32px 16px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:580px;background:#ffffff;border:1px solid #dfe7f2;border-radius:20px;overflow:hidden;">
            <tr>
              <td style="padding:28px 32px;border-bottom:1px solid #edf1f6;">
                <a href="https://getorvexa.in/" style="color:#17233d;font-size:19px;font-weight:800;letter-spacing:-.4px;text-decoration:none;">ORVEXA</a>
                <span style="display:block;margin-top:7px;color:#71809a;font-size:10px;font-weight:700;letter-spacing:.13em;text-transform:uppercase;">Thoughtful tools for accounting practices</span>
              </td>
            </tr>
            <tr>
              <td style="padding:34px 32px 36px;">
                <p style="margin:0 0 18px;color:#53627b;font-size:15px;line-height:1.7;">Hello {{name}},</p>
                <h1 style="margin:0 0 14px;color:#17233d;font-size:27px;line-height:1.25;letter-spacing:-.5px;">You're on the waitlist.</h1>
                <p style="margin:0;color:#53627b;font-size:15px;line-height:1.75;">Thank you for your interest in Orvexa. We've received your request and will share a thoughtful update when there's meaningful news.</p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:26px 0 22px;background:#f6f9ff;border:1px solid #dbe7fb;border-radius:15px;">
                  <tr>
                    <td style="padding:20px 21px;">
                      <div style="margin-bottom:8px;color:#3478f6;font-size:10px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;">Help us build</div>
                      <div style="color:#17233d;font-size:18px;font-weight:700;line-height:1.45;">the right tool for your practice.</div>
                      <p style="margin:9px 0 0;color:#64738a;font-size:13px;line-height:1.65;">If you have a moment, share how work happens in your practice. Your perspective will help us focus on what matters.</p>
                    </td>
                  </tr>
                </table>
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto 24px;">
                  <tr>
                    <td align="center" style="border-radius:11px;background:#3478f6;">
                      <a href="https://getorvexa.in/research" style="display:inline-block;padding:14px 22px;border-radius:11px;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;">Share your perspective&nbsp;&nbsp;&rarr;</a>
                    </td>
                  </tr>
                </table>
                <p style="margin:0;color:#8794a8;font-size:12px;line-height:1.65;">If you didn't join the waitlist, you can ignore this message.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 32px;background:#fbfcfe;border-top:1px solid #edf1f6;color:#8390a6;font-size:11px;line-height:1.6;text-align:center;">This message confirms your Orvexa waitlist request.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
$waitlist_html$,
    $waitlist_text$
You're on the Orvexa waitlist

Hello {{name}},

Thank you for your interest in Orvexa. We've received your request and will share a thoughtful update when there's meaningful news.

Help us build the right tool for your practice. If you have a moment, share how work happens in your practice. Your perspective will help us focus on what matters.

Share your perspective: https://getorvexa.in/research

If you didn't join the waitlist, you can ignore this message.

This message confirms your Orvexa waitlist request.
$waitlist_text$
  ),
  (
    'survey_thank_you',
    'Thank you for sharing your feedback',
    $survey_html$
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <title>Thank you for your feedback</title>
  </head>
  <body style="margin:0;padding:0;background:#f3f6fb;color:#17233d;font-family:Arial,Helvetica,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f3f6fb;font-size:1px;line-height:1px;">Thank you for helping us understand the needs of accounting practices.</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f6fb;">
      <tr>
        <td align="center" style="padding:32px 16px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:580px;background:#ffffff;border:1px solid #dfe7f2;border-radius:20px;overflow:hidden;">
            <tr>
              <td style="padding:28px 32px;border-bottom:1px solid #edf1f6;">
                <a href="https://getorvexa.in/" style="color:#17233d;font-size:19px;font-weight:800;letter-spacing:-.4px;text-decoration:none;">ORVEXA</a>
                <span style="display:block;margin-top:7px;color:#71809a;font-size:10px;font-weight:700;letter-spacing:.13em;text-transform:uppercase;">Thoughtful tools for accounting practices</span>
              </td>
            </tr>
            <tr>
              <td style="padding:34px 32px 36px;">
                <div style="width:42px;height:42px;border-radius:13px;background:#eaf2ff;color:#3478f6;font-size:20px;line-height:42px;text-align:center;">&#10003;</div>
                <h1 style="margin:22px 0 12px;color:#17233d;font-size:27px;line-height:1.25;letter-spacing:-.5px;">Thank you for sharing.</h1>
                <p style="margin:0 0 16px;color:#53627b;font-size:15px;line-height:1.75;">Your survey response has been received. We appreciate the time and care you put into describing your work.</p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:23px 0;background:#f6f9ff;border:1px solid #dbe7fb;border-radius:15px;">
                  <tr>
                    <td style="padding:19px 21px;color:#53627b;font-size:14px;line-height:1.75;">Your perspective helps us understand real practice workflows and decide what to improve next. Thank you for helping us build with care.</td>
                  </tr>
                </table>
                <p style="margin:0;color:#8794a8;font-size:12px;line-height:1.65;">We sent this note to confirm that your response was saved.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 32px;background:#fbfcfe;border-top:1px solid #edf1f6;color:#8390a6;font-size:11px;line-height:1.6;text-align:center;">Thank you for helping shape Orvexa.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
$survey_html$,
    $survey_text$
Thank you for sharing

Your survey response has been received. We appreciate the time and care you put into describing your work.

Your perspective helps us understand real practice workflows and decide what to improve next. Thank you for helping us build with care.

We sent this note to confirm that your response was saved.
$survey_text$
  ),
  (
    'email_verification',
    'Confirm your email address for Orvexa',
    $verification_html$
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <title>Confirm your email address</title>
  </head>
  <body style="margin:0;padding:0;background:#f3f6fb;color:#17233d;font-family:Arial,Helvetica,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f3f6fb;font-size:1px;line-height:1px;">Confirm your email address to continue with Orvexa.</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f6fb;">
      <tr>
        <td align="center" style="padding:32px 16px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:580px;background:#ffffff;border:1px solid #dfe7f2;border-radius:20px;overflow:hidden;">
            <tr>
              <td style="padding:28px 32px;border-bottom:1px solid #edf1f6;">
                <a href="https://getorvexa.in/" style="color:#17233d;font-size:19px;font-weight:800;letter-spacing:-.4px;text-decoration:none;">ORVEXA</a>
                <span style="display:block;margin-top:7px;color:#71809a;font-size:10px;font-weight:700;letter-spacing:.13em;text-transform:uppercase;">Thoughtful tools for accounting practices</span>
              </td>
            </tr>
            <tr>
              <td style="padding:34px 32px 36px;">
                <h1 style="margin:0 0 14px;color:#17233d;font-size:27px;line-height:1.25;letter-spacing:-.5px;">Confirm your email address.</h1>
                <p style="margin:0 0 22px;color:#53627b;font-size:15px;line-height:1.75;">Please confirm that you own this email address. Your waitlist request or research response will be completed after confirmation.</p>
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 24px;">
                  <tr>
                    <td align="center" style="border-radius:11px;background:#3478f6;">
                      <a href="{{verification_url}}" style="display:inline-block;padding:14px 22px;border-radius:11px;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;">Confirm email&nbsp;&nbsp;&rarr;</a>
                    </td>
                  </tr>
                </table>
                <p style="margin:0;color:#8794a8;font-size:12px;line-height:1.65;">This link expires in 24 hours. If you did not make this request, you can ignore this message. No updates will be sent unless you confirm.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 32px;background:#fbfcfe;border-top:1px solid #edf1f6;color:#8390a6;font-size:11px;line-height:1.6;text-align:center;">This one-time confirmation protects your inbox.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
$verification_html$,
    $verification_text$
Confirm your email address for Orvexa

Please confirm that you own this email address. Your waitlist request or research response will be completed after confirmation.

Confirm your email: {{verification_url}}

This link expires in 24 hours. If you did not make this request, you can ignore this message. No updates will be sent unless you confirm.
$verification_text$
  )
ON CONFLICT (template_key) DO UPDATE
SET subject = EXCLUDED.subject,
    html_template = EXCLUDED.html_template,
    text_template = EXCLUDED.text_template,
    updated_at = now();

CREATE TABLE IF NOT EXISTS public.website_email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL UNIQUE,
  template_key text NOT NULL REFERENCES public.website_email_templates (template_key) ON DELETE RESTRICT,
  recipient_email text NOT NULL CHECK (
    recipient_email = lower(btrim(recipient_email))
    AND char_length(recipient_email) <= 254
    AND recipient_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  ),
  template_variables jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(template_variables) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  last_error text,
  resend_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);

CREATE INDEX IF NOT EXISTS website_email_outbox_due_idx
  ON public.website_email_outbox (next_attempt_at, created_at)
  WHERE status IN ('pending', 'processing');

ALTER TABLE public.website_email_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.website_email_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.website_email_templates, public.website_email_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.website_email_templates TO service_role;
GRANT USAGE ON SCHEMA public TO service_role;

CREATE TABLE IF NOT EXISTS public.website_verified_emails (
  email text PRIMARY KEY CHECK (
    email = lower(btrim(email))
    AND char_length(email) <= 254
    AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  ),
  verified_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.website_email_verification_tokens (
  email text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('waitlist', 'research')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  pending_survey jsonb,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (email, purpose),
  CHECK (
    (purpose = 'waitlist' AND pending_survey IS NULL)
    OR (purpose = 'research' AND pending_survey IS NOT NULL AND jsonb_typeof(pending_survey) = 'object')
  )
);

ALTER TABLE public.website_verified_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.website_email_verification_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.website_verified_emails, public.website_email_verification_tokens FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.website_verified_emails, public.website_email_verification_tokens FROM service_role;
GRANT SELECT ON TABLE public.website_verified_emails TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_website_waitlist_confirmation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  normalized_email text := lower(btrim(coalesce(NEW.email, '')));
BEGIN
  IF NEW.consent IS TRUE
    AND NEW.email_verified_at IS NOT NULL
    AND normalized_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    INSERT INTO public.website_email_outbox (event_key, template_key, recipient_email, template_variables)
    VALUES (
      'waitlist:' || NEW.id::text,
      'waitlist_confirmation',
      normalized_email,
      jsonb_build_object('name', coalesce(nullif(btrim(NEW.name), ''), 'there'))
    )
    ON CONFLICT (event_key) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enqueue_validation_survey_thank_you()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  normalized_email text := lower(btrim(coalesce(NEW.email, '')));
BEGIN
  IF NEW.research_consent IS TRUE
    AND NEW.completed_at IS NOT NULL
    AND normalized_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    INSERT INTO public.website_email_outbox (event_key, template_key, recipient_email, template_variables)
    VALUES (
      'survey:' || NEW.id::text,
      'survey_thank_you',
      normalized_email,
      '{}'::jsonb
    )
    ON CONFLICT (event_key) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS website_waitlist_email_outbox ON public.website_waitlist;
CREATE TRIGGER website_waitlist_email_outbox
  AFTER INSERT OR UPDATE ON public.website_waitlist
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_website_waitlist_confirmation();

DROP TRIGGER IF EXISTS validation_survey_email_outbox ON public.validation_survey;
CREATE TRIGGER validation_survey_email_outbox
  AFTER INSERT ON public.validation_survey
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_validation_survey_thank_you();

CREATE OR REPLACE FUNCTION public.request_website_email_verification(
  p_email text,
  p_purpose text,
  p_token_hash text,
  p_expires_at timestamptz,
  p_verification_url_ciphertext text,
  p_survey_payload jsonb DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  normalized_email text := lower(btrim(coalesce(p_email, '')));
  previous_token_hash text;
BEGIN
  IF normalized_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
    OR char_length(normalized_email) > 254
    OR p_purpose IS NULL
    OR p_purpose NOT IN ('waitlist', 'research')
    OR p_token_hash IS NULL
    OR p_token_hash !~ '^[a-f0-9]{64}$'
    OR p_expires_at IS NULL
    OR p_expires_at <= now()
    OR p_expires_at > now() + interval '24 hours'
    OR p_verification_url_ciphertext IS NULL
    OR p_verification_url_ciphertext !~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'Invalid email verification request.' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.website_verified_emails AS verified
    WHERE verified.email = normalized_email
  ) THEN
    RETURN 'already_verified';
  END IF;

  IF p_purpose = 'waitlist' AND NOT EXISTS (
    SELECT 1 FROM public.website_waitlist AS entry
    WHERE entry.email = normalized_email AND entry.consent IS TRUE
  ) THEN
    RAISE EXCEPTION 'Waitlist request not found.' USING ERRCODE = 'P0002';
  END IF;

  IF p_purpose = 'research' AND (
    jsonb_typeof(p_survey_payload) IS DISTINCT FROM 'object'
    OR p_survey_payload ->> 'email' IS DISTINCT FROM normalized_email
    OR p_survey_payload ->> 'research_consent' IS DISTINCT FROM 'true'
  ) THEN
    RAISE EXCEPTION 'Invalid survey verification request.' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.website_email_verification_tokens
  WHERE expires_at <= now();

  SELECT token_hash INTO previous_token_hash
  FROM public.website_email_verification_tokens
  WHERE email = normalized_email AND purpose = p_purpose
  FOR UPDATE;

  IF previous_token_hash IS NOT NULL THEN
    UPDATE public.website_email_outbox
    SET status = 'failed',
        claimed_at = NULL,
        template_variables = '{}'::jsonb,
        last_error = 'Superseded by a newer verification request.'
    WHERE event_key = 'verification:' || p_purpose || ':' || previous_token_hash
      AND status = 'pending';
  END IF;

  INSERT INTO public.website_email_verification_tokens (
    email, purpose, token_hash, pending_survey, expires_at
  )
  VALUES (
    normalized_email, p_purpose, p_token_hash, p_survey_payload, p_expires_at
  )
  ON CONFLICT (email, purpose) DO UPDATE
  SET token_hash = EXCLUDED.token_hash,
      pending_survey = EXCLUDED.pending_survey,
      expires_at = EXCLUDED.expires_at,
      created_at = now();

  INSERT INTO public.website_email_outbox (event_key, template_key, recipient_email, template_variables)
  VALUES (
    'verification:' || p_purpose || ':' || p_token_hash,
    'email_verification',
    normalized_email,
    jsonb_build_object('verification_url_ciphertext', p_verification_url_ciphertext)
  );
  RETURN 'verification_sent';
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_website_email(p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  token_record public.website_email_verification_tokens%ROWTYPE;
  survey_record record;
BEGIN
  IF p_token_hash !~ '^[a-f0-9]{64}$' THEN
    RETURN false;
  END IF;

  SELECT * INTO token_record
  FROM public.website_email_verification_tokens
  WHERE token_hash = p_token_hash AND expires_at > now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO public.website_verified_emails (email)
  VALUES (token_record.email)
  ON CONFLICT (email) DO NOTHING;

  UPDATE public.website_waitlist
  SET email_verified_at = coalesce(email_verified_at, now())
  WHERE email = token_record.email AND consent IS TRUE;

  FOR survey_record IN
    SELECT pending_survey
    FROM public.website_email_verification_tokens
    WHERE email = token_record.email
      AND purpose = 'research'
      AND expires_at > now()
      AND pending_survey IS NOT NULL
  LOOP
    INSERT INTO public.validation_survey (
      email, research_consent, firm_size, monthly_clients, monthly_pages, current_tools,
      current_tools_other, current_monthly_spend, pain_points, decision_authority, pilot_interest,
      peak_multiplier, doc_type_mix, whatsapp_usage, whatsapp_messages_month, team_roles,
      filing_method, max_monthly_budget, preferred_billing, module_interest, data_residency,
      migration_pain, referral_source, interview_email, nps_score, years_in_practice, service_mix,
      current_practice_tool, biggest_time_sink, num_partners, staff_breakdown, multi_location,
      review_process, onboarding_flow, user_role, daily_tasks, hours_manual_entry_week,
      daily_tools, recommend_to_partner, source, completed_at
    )
    SELECT
      response.email, response.research_consent, response.firm_size, response.monthly_clients,
      response.monthly_pages, response.current_tools, response.current_tools_other,
      response.current_monthly_spend, response.pain_points, response.decision_authority,
      response.pilot_interest, response.peak_multiplier, response.doc_type_mix,
      response.whatsapp_usage, response.whatsapp_messages_month, response.team_roles,
      response.filing_method, response.max_monthly_budget, response.preferred_billing,
      response.module_interest, response.data_residency, response.migration_pain,
      response.referral_source, response.interview_email, response.nps_score,
      response.years_in_practice, response.service_mix, response.current_practice_tool,
      response.biggest_time_sink, response.num_partners, response.staff_breakdown,
      response.multi_location, response.review_process, response.onboarding_flow,
      response.user_role, response.daily_tasks, response.hours_manual_entry_week,
      response.daily_tools, response.recommend_to_partner, 'website', now()
    FROM jsonb_populate_record(
      NULL::public.validation_survey,
      survey_record.pending_survey
    ) AS response
    WHERE NOT EXISTS (
      SELECT 1 FROM public.validation_survey AS existing
      WHERE lower(existing.email) = lower(response.email)
    );
  END LOOP;

  DELETE FROM public.website_email_verification_tokens
  WHERE email = token_record.email;
  UPDATE public.website_email_outbox
  SET status = 'failed',
      claimed_at = NULL,
      template_variables = '{}'::jsonb,
      last_error = 'Email address already verified.'
  WHERE recipient_email = token_record.email
    AND template_key = 'email_verification'
    AND status = 'pending';
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_expired_website_email_verifications()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  removed_count integer;
BEGIN
  DELETE FROM public.website_email_verification_tokens
  WHERE expires_at <= now();
  GET DIAGNOSTICS removed_count = ROW_COUNT;
  UPDATE public.website_email_outbox AS queue
  SET status = 'failed',
      claimed_at = NULL,
      template_variables = '{}'::jsonb,
      last_error = 'Email verification link expired.'
  WHERE queue.template_key = 'email_verification'
    AND queue.status IN ('pending', 'processing')
    AND queue.event_key LIKE 'verification:%'
    AND NOT EXISTS (
      SELECT 1
      FROM public.website_email_verification_tokens AS token
      WHERE queue.event_key = 'verification:' || token.purpose || ':' || token.token_hash
    );
  RETURN removed_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_website_email_outbox(p_limit integer DEFAULT 10)
RETURNS SETOF public.website_email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT queue.id
    FROM public.website_email_outbox AS queue
    JOIN public.website_email_templates AS template USING (template_key)
    WHERE template.is_active
      AND (
        (queue.status = 'pending' AND queue.next_attempt_at <= now())
        OR (queue.status = 'processing' AND queue.claimed_at < now() - interval '5 minutes')
      )
    ORDER BY queue.next_attempt_at, queue.created_at
    FOR UPDATE OF queue SKIP LOCKED
    LIMIT greatest(1, least(coalesce(p_limit, 10), 25))
  )
  UPDATE public.website_email_outbox AS queue
  SET status = 'processing',
      claimed_at = now(),
      attempts = queue.attempts + 1
  FROM candidates
  WHERE queue.id = candidates.id
  RETURNING queue.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_website_email_outbox(p_outbox_id uuid, p_resend_message_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.website_email_outbox
  SET status = 'sent',
      sent_at = now(),
      claimed_at = NULL,
      last_error = NULL,
      resend_message_id = left(p_resend_message_id, 256),
      template_variables = '{}'::jsonb
  WHERE id = p_outbox_id AND status = 'processing';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_website_email_outbox(p_outbox_id uuid, p_error text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  new_status text;
BEGIN
  UPDATE public.website_email_outbox
  SET status = CASE WHEN attempts >= 8 THEN 'failed' ELSE 'pending' END,
      next_attempt_at = now() + make_interval(secs => least(3600, 60 * power(2, least(attempts - 1, 6))::integer)),
      claimed_at = NULL,
      last_error = left(coalesce(nullif(btrim(p_error), ''), 'Email delivery failed.'), 1000),
      template_variables = CASE WHEN attempts >= 8 THEN '{}'::jsonb ELSE template_variables END
  WHERE id = p_outbox_id AND status = 'processing'
  RETURNING status INTO new_status;
  RETURN new_status;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_website_waitlist_confirmation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enqueue_validation_survey_thank_you() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.request_website_email_verification(text, text, text, timestamptz, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_website_email(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cleanup_expired_website_email_verifications() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_website_email_outbox(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_website_email_outbox(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_website_email_outbox(uuid, text) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON TABLE public.website_waitlist FROM PUBLIC, anon, authenticated;
REVOKE INSERT ON TABLE public.validation_survey FROM PUBLIC, anon, authenticated;
GRANT INSERT ON TABLE public.validation_survey TO service_role;
REVOKE ALL ON FUNCTION public.join_website_waitlist(text, boolean, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.join_website_waitlist(text, boolean, text, text)
  TO service_role;

GRANT EXECUTE ON FUNCTION public.claim_website_email_outbox(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_website_email_outbox(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_website_email_outbox(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.request_website_email_verification(text, text, text, timestamptz, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_website_email(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_website_email_verifications() TO service_role;

COMMENT ON TABLE public.website_email_templates IS
  'Private source templates for transactional Orvexa website emails. The server-side worker renders these rows.';
COMMENT ON TABLE public.website_email_outbox IS
  'Private transactional email queue populated by successful waitlist and completed survey inserts.';

NOTIFY pgrst, 'reload schema';
COMMIT;
