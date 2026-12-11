-- Migration 044: cost lines for the Management Report (first use: cattle direct costs)
-- One row per cost line under an income commodity (e.g. Cattle): mapped to a Xero account,
-- with a budget and an optional spend period. Actuals come live from the Xero Profit & Loss.
CREATE TABLE IF NOT EXISTS mgmt_costs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id            text NOT NULL REFERENCES farms(id),
  season             text NOT NULL,                 -- e.g. '2026-27'
  income_id          uuid REFERENCES mgmt_income(id) ON DELETE CASCADE,  -- the commodity these costs belong to
  name               text NOT NULL,                 -- e.g. 'Animal health'
  xero_account_id    text,                          -- Xero AccountID (UUID)
  xero_account_name  text,                          -- display only, e.g. '308.001 · Animal Health'
  budget_amount      numeric,                       -- full-year budget ($, ex GST)
  expected_month     int CHECK (expected_month BETWEEN 1 AND 12),     -- spend from (NULL = even across the year)
  expected_month_to  int CHECK (expected_month_to BETWEEN 1 AND 12),  -- spend to (NULL = single month)
  sort_order         int DEFAULT 0,
  notes              text,
  created_by         uuid REFERENCES auth.users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mgmt_costs_farm_season ON mgmt_costs (farm_id, season);

ALTER TABLE mgmt_costs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "mgmt_costs_read"  ON mgmt_costs;
DROP POLICY IF EXISTS "mgmt_costs_write" ON mgmt_costs;
CREATE POLICY "mgmt_costs_read"  ON mgmt_costs FOR SELECT USING (can_read(farm_id));
CREATE POLICY "mgmt_costs_write" ON mgmt_costs FOR ALL    USING (can_write(farm_id));

-- Live updates across sessions
DO $$ BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE mgmt_costs;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
