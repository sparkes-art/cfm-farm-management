-- Migration 037: Stock EOM journals
-- One month-end journal per farm / stock category / month (seed first; grain,
-- fertiliser and chemical can reuse the same table later via `category`).
--
-- The journal lines are stored exactly as reviewed, so what was sent to Xero
-- can always be shown again even if rates or quantities change afterwards.
--
-- Run in Supabase SQL editor for project cfm-prod (nqvfuqvindsgnogejaei)

-- ── 1. Table ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS stock_journals (
  id                      UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id                 TEXT        NOT NULL,
  category                TEXT        NOT NULL,          -- 'seed' (later: 'grain', 'fertiliser', 'chemical')
  period_year             INT         NOT NULL,
  period_month            INT         NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  period_id               UUID,                          -- stock_periods.id (informational)
  stocktake_session_id    UUID,                          -- the finalised count this journal is based on
  journal_date            DATE        NOT NULL,          -- period end
  narration               TEXT        NOT NULL,
  item_lines              JSONB       NOT NULL DEFAULT '[]'::jsonb,  -- per-variety workings (kg, rate, $)
  journal_lines           JSONB       NOT NULL DEFAULT '[]'::jsonb,  -- [{account_code, account_name, description, debit, credit}]
  total_debit             NUMERIC(14,2) NOT NULL DEFAULT 0,
  status                  TEXT        NOT NULL DEFAULT 'draft'
                            CHECK (status IN ('draft', 'posted')),
  posted_via              TEXT        CHECK (posted_via IN ('xero', 'manual')),
  xero_journal_id         TEXT,
  adjustment_movement_ids UUID[]      NOT NULL DEFAULT '{}',  -- variance adjustments written to the ledger on posting
  created_by              UUID,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_by               UUID,
  posted_at               TIMESTAMPTZ,

  UNIQUE (farm_id, category, period_year, period_month)
);

CREATE INDEX IF NOT EXISTS stock_journals_farm ON stock_journals (farm_id, category, period_year, period_month);

-- ── 2. RLS ───────────────────────────────────────────────────────────────────
ALTER TABLE stock_journals ENABLE ROW LEVEL SECURITY;

CREATE POLICY "stock_journals_select" ON stock_journals
  FOR SELECT USING (can_read(farm_id));
CREATE POLICY "stock_journals_insert" ON stock_journals
  FOR INSERT WITH CHECK (can_write(farm_id));
-- A posted journal is locked: only drafts can be edited or deleted from the app.
CREATE POLICY "stock_journals_update" ON stock_journals
  FOR UPDATE USING (can_write(farm_id) AND status = 'draft')
  WITH CHECK (can_write(farm_id));
CREATE POLICY "stock_journals_delete" ON stock_journals
  FOR DELETE USING (can_write(farm_id) AND status = 'draft');

-- ── 3. Realtime ───────────────────────────────────────────────────────────────
ALTER PUBLICATION supabase_realtime ADD TABLE stock_journals;

-- ── 4. Updated-at trigger (set_updated_at() created in migration 035) ────────
CREATE TRIGGER stock_journals_updated_at
  BEFORE UPDATE ON stock_journals
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── 5. Verify ─────────────────────────────────────────────────────────────────
-- SELECT count(*) FROM stock_journals;   -- expect 0
