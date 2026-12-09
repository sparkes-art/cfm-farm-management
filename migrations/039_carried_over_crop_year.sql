-- 039_carried_over_crop_year.sql
-- Management report · Carried Over Income
-- Each carried-over line records the crop year its produce came from, so sales of
-- that crop year made during the report season can be matched from invoices.
-- Safe to run more than once.

ALTER TABLE mgmt_crop_types
  ADD COLUMN IF NOT EXISTS crop_year TEXT;   -- e.g. '2025-26'; null = the season before the report season

COMMENT ON COLUMN mgmt_crop_types.crop_year IS
  'Carried Over Income lines: crop year of the produce on hand. Sales are matched on invoice sale lines with this crop_year.';
