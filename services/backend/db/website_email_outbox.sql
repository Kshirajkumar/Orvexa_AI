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
  AFTER INSERT ON public.website_waitlist
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_website_waitlist_confirmation();

DROP TRIGGER IF EXISTS validation_survey_email_outbox ON public.validation_survey;
CREATE TRIGGER validation_survey_email_outbox
  AFTER INSERT ON public.validation_survey
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_validation_survey_thank_you();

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
      resend_message_id = left(p_resend_message_id, 256)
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
      last_error = left(coalesce(nullif(btrim(p_error), ''), 'Email delivery failed.'), 1000)
  WHERE id = p_outbox_id AND status = 'processing'
  RETURNING status INTO new_status;
  RETURN new_status;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_website_waitlist_confirmation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enqueue_validation_survey_thank_you() FROM PUBLIC, anon, authenticated;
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

COMMENT ON TABLE public.website_email_templates IS
  'Private source templates for transactional Orvexa website emails. The server-side worker renders these rows.';
COMMENT ON TABLE public.website_email_outbox IS
  'Private transactional email queue populated by successful waitlist and completed survey inserts.';

NOTIFY pgrst, 'reload schema';
COMMIT;
