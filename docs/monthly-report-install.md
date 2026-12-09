# Monthly Report — install guide

## Before you start
- You need access to the Supabase SQL Editor for cfm-prod.
- Migrations 038 (crop plan) and 039 (carried over income) should already be run.

## Step 1 — Run the SQL
Supabase → SQL Editor → paste all of `migrations/040_monthly_reports.sql` → Run.
**Expected:** "Success. No rows returned." Safe to run twice.
It creates `monthly_reports` (one row per farm per month) with row-level security, realtime and the updated-at trigger.

## Step 2 — Open it
Hard-refresh the app (Ctrl/Cmd + Shift + R). **Monthly Report** appears in the sidebar under Office, below Management Report.
**Expected:** it opens on last month for the active farm and season.

## Step 3 — Write a report
- Pick the month at the top. Every section starts pre-filled from the system:
  - Summary: "What changed this month" table, last month against this month
  - Season & weather: weather station and rain gauge, long-term averages
  - Water: licences, meter readings (bores)
  - Cropping: crop plan, planting operations, budget yields; type a reforecast only where it has really changed
  - From the field: operator notes from planting sessions (tick up to three)
  - From the agronomist: agronomy visit reports that month (tick to include)
  - Inputs: stocktake ledger, used and on hand, at average cost
  - Livestock: livestock movements by class
  - Marketing: contracts, Management Report budget prices, daily price feeds; up to two price charts
- Manual sections: BOM seasonal outlook (enter the percentages from bom.gov.au/climate/outlooks), WHS figures, yield zone map image, cover photo and up to four photos.
- Untick "Include in report" to leave a section out. Everything saves as you type.

## Step 4 — Preview and export
- **Preview PDF** shows the exact A4 landscape pages. A red bar warns if a page is too full.
- **Export PDF** opens the print window: choose **Save as PDF**, layout Landscape is set automatically. Turn on "Background graphics" if your browser asks.
- **Finalise & export PDF** (click twice) freezes the figures as at month end, locks the report, then exports. **Reopen as draft** unlocks it and refreshes the figures.

## Troubleshooting
| What you see | Why | Fix |
|---|---|---|
| "Run migration 040 in Supabase first" | Table not created | Step 1 |
| A section says "left out" with no data | That farm has no data in that module | Fill the module, or leave the section out |
| Red "page is too full" bar in preview | Commentary too long for the page | Shorten the commentary or leave a section out |
| PDF has white tables/tiles | Browser printing without backgrounds | Tick "Background graphics" in the print window |
| No price chart | No daily prices for that commodity, or no contracts | Check the price feeds / Outputs contracts |
| Photo upload fails | Storage permissions on `cfm-documents` | Check the bucket allows uploads for signed-in users |

## Known limits (flagged)
- BOM publishes outlooks as maps only, so the percentages are typed in.
- Inputs show used and on hand; still-to-use and to-buy need input plans in the system first.
- The yield zone map is an uploaded image until the yield analysis module is built in.
- WHS has no module yet, so its four figures are typed in.
