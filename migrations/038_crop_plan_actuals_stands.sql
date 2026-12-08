-- Migration 038: Crop plan — actuals, area taken out, permanent stands
--
-- 1. crop_plan_entries: actual crop (when no Operations session records it),
--    planted date, and area taken out after planting (date + free-text comment).
--    area_loss_ha already exists and holds the taken-out hectares.
--    Effective ha = planted ha − area taken out. Reporting uses effective ha.
-- 2. crop_types: a crop can default to a permanent stand (tree crop, perennial
--    pasture, perennial hay) with a renewal interval.
-- 3. crop_stands: permanent stands per paddock. A stand runs from established_on
--    until ended_on (taken out or renewed), so a Rhodes stand can be taken out and
--    the paddock returned to annual crops. Paddock stored by name, never by id.
--
-- Run in Supabase SQL editor for project cfm-prod (nqvfuqvindsgnogejaei)

-- ── 1. crop_plan_entries ─────────────────────────────────────────────────────
ALTER TABLE crop_plan_entries
  ADD COLUMN IF NOT EXISTS actual_commodity  TEXT,
  ADD COLUMN IF NOT EXISTS actual_variety    TEXT,
  ADD COLUMN IF NOT EXISTS planted_date      DATE,
  ADD COLUMN IF NOT EXISTS area_loss_ha      NUMERIC,
  ADD COLUMN IF NOT EXISTS area_out_date     DATE,
  ADD COLUMN IF NOT EXISTS area_out_comment  TEXT;

-- ── 2. crop_types ────────────────────────────────────────────────────────────
ALTER TABLE crop_types
  ADD COLUMN IF NOT EXISTS is_permanent    BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS permanent_kind  TEXT,          -- 'Tree crop' | 'Perennial pasture' | 'Perennial hay'
  ADD COLUMN IF NOT EXISTS renew_years     INT;           -- null = no planned renewal (e.g. tree crops)

-- ── 3. crop_stands ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS crop_stands (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id         TEXT        NOT NULL,
  paddock_name    TEXT        NOT NULL,      -- plain text, never a paddocks.id link
  sub_block       TEXT,
  commodity       TEXT        NOT NULL,      -- crop, e.g. 'Rhodes grass'
  variety         TEXT,
  kind            TEXT,                      -- 'Tree crop' | 'Perennial pasture' | 'Perennial hay'
  ha              NUMERIC,
  established_on  DATE        NOT NULL,
  renew_years     INT,
  ended_on        DATE,                      -- null = still standing
  end_type        TEXT        CHECK (end_type IN ('taken_out', 'renewed')),
  end_comment     TEXT,
  notes           TEXT,
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crop_stands_farm ON crop_stands (farm_id, paddock_name);

ALTER TABLE crop_stands ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "crop_stands_select" ON crop_stands;
DROP POLICY IF EXISTS "crop_stands_insert" ON crop_stands;
DROP POLICY IF EXISTS "crop_stands_update" ON crop_stands;
DROP POLICY IF EXISTS "crop_stands_delete" ON crop_stands;
CREATE POLICY "crop_stands_select" ON crop_stands FOR SELECT USING (can_read(farm_id));
CREATE POLICY "crop_stands_insert" ON crop_stands FOR INSERT WITH CHECK (can_write(farm_id));
CREATE POLICY "crop_stands_update" ON crop_stands FOR UPDATE USING (can_write(farm_id)) WITH CHECK (can_write(farm_id));
CREATE POLICY "crop_stands_delete" ON crop_stands FOR DELETE USING (can_write(farm_id));

DO $$ BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE crop_stands;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DROP TRIGGER IF EXISTS crop_stands_updated_at ON crop_stands;
CREATE TRIGGER crop_stands_updated_at
  BEFORE UPDATE ON crop_stands
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── 4. Defaults for known perennials (edit in Settings › Commodities later) ──
UPDATE crop_types SET is_permanent = true, permanent_kind = 'Perennial pasture', renew_years = 10
  WHERE name ILIKE '%rhodes%' AND NOT is_permanent;
UPDATE crop_types SET is_permanent = true, permanent_kind = 'Perennial hay', renew_years = 5
  WHERE name ILIKE '%lucerne%' AND NOT is_permanent;

-- ── 5. Verify ────────────────────────────────────────────────────────────────
-- SELECT name, is_permanent, permanent_kind, renew_years FROM crop_types WHERE is_permanent;
-- SELECT count(*) FROM crop_stands;   -- expect 0
