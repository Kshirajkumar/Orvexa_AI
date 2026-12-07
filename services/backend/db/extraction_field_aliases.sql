-- Versioned extraction profiles use these aliases to map source-specific labels
-- to the existing category contracts. NULL owner_user_id means system-owned.
CREATE TABLE IF NOT EXISTS public.extraction_field_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (
    category IN ('GST', 'IncomeTax', 'Form16', 'BankStatement', 'Notice', 'General', 'ITR1', 'ITR2')
  ),
  alias_label text NOT NULL CHECK (length(btrim(alias_label)) BETWEEN 1 AND 160),
  normalized_alias text NOT NULL CHECK (length(btrim(normalized_alias)) BETWEEN 1 AND 160),
  canonical_field text NOT NULL CHECK (length(btrim(canonical_field)) BETWEEN 1 AND 160),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS extraction_field_aliases_system_unique
  ON public.extraction_field_aliases (category, normalized_alias)
  WHERE owner_user_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS extraction_field_aliases_practice_unique
  ON public.extraction_field_aliases (owner_user_id, category, normalized_alias)
  WHERE owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS extraction_field_aliases_owner_category_idx
  ON public.extraction_field_aliases (owner_user_id, category);

ALTER TABLE public.extraction_field_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.extraction_field_aliases FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.extraction_field_aliases TO service_role;

INSERT INTO public.extraction_field_aliases
  (owner_user_id, category, alias_label, normalized_alias, canonical_field)
SELECT NULL, seed.category, seed.alias_label, seed.normalized_alias, seed.canonical_field
FROM (VALUES
  ('GST', 'invoice no', 'invoice no', 'invoice_number'),
  ('GST', 'bill no', 'bill no', 'invoice_number'),
  ('GST', 'invoice date', 'invoice date', 'invoice_date'),
  ('GST', 'bill date', 'bill date', 'invoice_date'),
  ('GST', 'supplier name', 'supplier name', 'vendor_name'),
  ('GST', 'seller name', 'seller name', 'vendor_name'),
  ('GST', 'supplier gstin', 'supplier gstin', 'vendor_gstin'),
  ('GST', 'seller gstin', 'seller gstin', 'vendor_gstin'),
  ('GST', 'customer gstin', 'customer gstin', 'buyer_gstin'),
  ('GST', 'buyer gstin', 'buyer gstin', 'buyer_gstin'),
  ('GST', 'total taxable value', 'total taxable value', 'taxable_value'),
  ('GST', 'total tax', 'total tax', 'total_gst'),
  ('GST', 'invoice total', 'invoice total', 'grand_total'),
  ('GST', 'total invoice value', 'total invoice value', 'grand_total'),
  ('Form16', 'gross salary', 'gross salary', 'gross_salary'),
  ('Form16', 'gross pay', 'gross pay', 'gross_salary'),
  ('Form16', 'employee name', 'employee name', 'employee_name'),
  ('Form16', 'taxpayer name', 'taxpayer name', 'employee_name'),
  ('Form16', 'name of employee', 'name of employee', 'employee_name'),
  ('Form16', 'pan no', 'pan no', 'employee_pan'),
  ('Form16', 'pan number', 'pan no', 'employee_pan'),
  ('Form16', 'permanent account number', 'permanent account no', 'employee_pan'),
  ('Form16', 'tax deducted', 'tax deducted', 'total_tds'),
  ('Form16', 'tds deducted', 'tds deducted', 'total_tds'),
  ('Form16', 'tds', 'tds', 'total_tds'),
  ('BankStatement', 'account number', 'account no', 'account_number'),
  ('BankStatement', 'a/c number', 'a/c no', 'account_number'),
  ('BankStatement', 'account no', 'account no', 'account_number'),
  ('BankStatement', 'account holder', 'account holder', 'account_holder'),
  ('BankStatement', 'account holder name', 'account holder name', 'account_holder'),
  ('BankStatement', 'opening balance', 'opening balance', 'opening_balance'),
  ('BankStatement', 'closing balance', 'closing balance', 'closing_balance'),
  ('IncomeTax', 'taxpayer name', 'taxpayer name', 'taxpayer_name'),
  ('IncomeTax', 'name of taxpayer', 'name of taxpayer', 'taxpayer_name'),
  ('IncomeTax', 'pan no', 'pan no', 'pan'),
  ('IncomeTax', 'pan number', 'pan no', 'pan'),
  ('IncomeTax', 'gross total income', 'gross total income', 'gross_total_income'),
  ('IncomeTax', 'total income', 'total income', 'total_income'),
  ('IncomeTax', 'tds deducted', 'tds deducted', 'tds_deducted'),
  ('ITR1', 'taxpayer name', 'taxpayer name', 'name'),
  ('ITR1', 'pan no', 'pan no', 'pan'),
  ('ITR1', 'pan number', 'pan no', 'pan'),
  ('ITR1', 'gross total income', 'gross total income', 'gross_total_income'),
  ('ITR1', 'total income', 'total income', 'total_income'),
  ('ITR1', 'tds deducted', 'tds deducted', 'tds_total'),
  ('ITR2', 'taxpayer name', 'taxpayer name', 'name'),
  ('ITR2', 'pan no', 'pan no', 'pan'),
  ('ITR2', 'pan number', 'pan no', 'pan'),
  ('ITR2', 'gross total income', 'gross total income', 'gross_total_income'),
  ('ITR2', 'total income', 'total income', 'total_income'),
  ('ITR2', 'tds deducted', 'tds deducted', 'tds_total')
) AS seed(category, alias_label, normalized_alias, canonical_field)
WHERE NOT EXISTS (
  SELECT 1
  FROM public.extraction_field_aliases existing
  WHERE existing.owner_user_id IS NULL
    AND existing.category = seed.category
    AND existing.normalized_alias = seed.normalized_alias
)
ON CONFLICT (category, normalized_alias) WHERE owner_user_id IS NULL DO NOTHING;
