-- 040_monthly_reports.sql
-- Monthly investor report: one row per farm per month.
-- content  = what the manager writes: commentary per section, picked notes, photos,
--            BOM outlook, WHS figures, yield reforecasts.
-- snapshot = the system figures, frozen when the report is finalised.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS monthly_reports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id       TEXT NOT NULL,
  season        TEXT NOT NULL,                 -- e.g. '2026-27'
  report_month  TEXT NOT NULL,                 -- 'YYYY-MM'
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','final')),
  content       JSONB NOT NULL DEFAULT '{}'::jsonb,
  snapshot      JSONB,
  finalised_at  TIMESTAMPTZ,
  finalised_by  UUID,
  created_by    UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (farm_id, report_month)
);

CREATE INDEX IF NOT EXISTS monthly_reports_farm_idx ON monthly_reports (farm_id, report_month DESC);

ALTER TABLE monthly_reports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "monthly_reports_select" ON monthly_reports;
DROP POLICY IF EXISTS "monthly_reports_insert" ON monthly_reports;
DROP POLICY IF EXISTS "monthly_reports_update" ON monthly_reports;
DROP POLICY IF EXISTS "monthly_reports_delete" ON monthly_reports;
CREATE POLICY "monthly_reports_select" ON monthly_reports FOR SELECT USING (can_read(farm_id));
CREATE POLICY "monthly_reports_insert" ON monthly_reports FOR INSERT WITH CHECK (can_write(farm_id));
CREATE POLICY "monthly_reports_update" ON monthly_reports FOR UPDATE USING (can_write(farm_id)) WITH CHECK (can_write(farm_id));
CREATE POLICY "monthly_reports_delete" ON monthly_reports FOR DELETE USING (can_write(farm_id) AND status = 'draft');

DROP TRIGGER IF EXISTS monthly_reports_updated_at ON monthly_reports;
CREATE TRIGGER monthly_reports_updated_at BEFORE UPDATE ON monthly_reports
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DO $$ BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE monthly_reports;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
