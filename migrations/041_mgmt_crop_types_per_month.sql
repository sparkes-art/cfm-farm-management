-- 041: allow a budget class to have one line per sale month
-- (livestock: e.g. Prior Year Steers sold in Oct and again in Apr).
-- Was UNIQUE (income_id, crop_type). Crop rows have no month, so they stay one per crop type.
-- Safe to run twice.
ALTER TABLE mgmt_crop_types DROP CONSTRAINT IF EXISTS mgmt_crop_types_income_id_crop_type_key;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mgmt_crop_types_income_type_month_key') THEN
    ALTER TABLE mgmt_crop_types
      ADD CONSTRAINT mgmt_crop_types_income_type_month_key
      UNIQUE NULLS NOT DISTINCT (income_id, crop_type, expected_month);
  END IF;
END $$;
