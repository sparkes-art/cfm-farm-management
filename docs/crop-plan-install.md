# Crop Plan (A2) — install

## 1. Run the SQL in Supabase first
Supabase → SQL Editor → paste the whole of `migrations/038_crop_plan_actuals_stands.sql` → Run.

It adds:
- `crop_plan_entries`: actual_commodity, actual_variety, planted_date, area_loss_ha, area_out_date, area_out_comment
- `crop_types`: is_permanent, permanent_kind, renew_years (Rhodes → perennial pasture, 10 yrs; Lucerne → perennial hay, 5 yrs)
- new table `crop_stands` for permanent crops (RLS, realtime, updated_at trigger)

Safe to run twice. Until it's run, the crop plan shows a yellow banner and saving planted crop/date or area taken out will fail.

## 2. What changed in the app
- **Agronomy → Crop Plan**: dense grid for one season, Summer/Winter, All / Annual / Permanent tabs.
  - Annual: plan crop + ha vs actual crop + planted ha, planted date, area taken out (▸ shows the comment), effective ha, variance, status. Unplanned paddocks show as **No plan**.
  - Actual comes from closed Operations planting sessions (marked "ops"); otherwise it can be entered on the row.
  - Permanent: stands carry over every season. **Renew** resets the age; **Take out** ends the stand and offers to plan the next crop.
  - Bulk: tick rows → Assign crop / Mark as permanent stand / Remove from plan.
- **Settings → Commodities & Crop Types**: click a crop type name to mark it permanent (kind, usual renewal years). Adding that crop to a paddock then defaults to a permanent stand; it can be unticked to grow it as an annual.

## 3. Not yet switched to effective ha
Management report, gross margin, yield per ha and reconciliation still use planted ha. Effective ha = planted − taken out; switching those over is the next step.
