-- Migration 045: month-by-month budget timing for cost lines
-- payment_schedule = [{month: 10, pct: 50}, {month: 3, pct: 50}] (calendar months, pct of the year's budget).
-- When set it overrides expected_month / expected_month_to.
ALTER TABLE mgmt_costs ADD COLUMN IF NOT EXISTS payment_schedule jsonb;
