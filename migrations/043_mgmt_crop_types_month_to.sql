-- Migration 043: sale period for carried over lines
-- expected_month = first sale month, expected_month_to = last sale month (NULL = single month).
-- Budget is spread evenly over the months in between (wrapping past December where needed).
ALTER TABLE mgmt_crop_types
  ADD COLUMN IF NOT EXISTS expected_month_to int CHECK (expected_month_to BETWEEN 1 AND 12);
