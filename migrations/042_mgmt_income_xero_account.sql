-- Migration 042: Xero account link for Management Report income lines
-- Each Other Income line (Agistment, Lease Income, ...) can be mapped to one Xero income account.
-- The report pulls that account's YTD amount from the Xero P&L as the line's actual.
ALTER TABLE mgmt_income
  ADD COLUMN IF NOT EXISTS xero_account_id   text,
  ADD COLUMN IF NOT EXISTS xero_account_name text;

COMMENT ON COLUMN mgmt_income.xero_account_id   IS 'Xero AccountID (UUID) whose P&L amount is this line''s actual';
COMMENT ON COLUMN mgmt_income.xero_account_name IS 'Xero account name at the time it was mapped (display only)';
