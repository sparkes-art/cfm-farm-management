# Management Report · Carried Over Income — install

## 1. Run the SQL first
Supabase → SQL Editor → paste `migrations/039_carried_over_crop_year.sql` → Run. Safe to run twice.
It adds `crop_year` to `mgmt_crop_types`. Until it's run, saving a carried over line shows "Run migration 039".

## 2. What changed
- "On-Hand Inventory" is now **Carried Over Income** (still below the line, still excluded from farming income).
- One table instead of a card per commodity. **+ Add line** → pick a crop type (from your crop type list), its crop year (defaults to last season), quantity on hand, unit, budget price, expected month.
- Each line shows: on hand, budget $, **sold and sales to the YTD month**, average $/unit achieved, still to sell (units and $ at budget price).
- Sales come from invoices: sale lines tagged with that crop year, dated in this season up to the YTD month selected at the top. Matched on the crop type name, else the crop type's commodity. If two lines share a commodity and crop year, sales are split by units on hand and marked "shared".
- Seed transfers and expense-only batches never count as sales.
- Existing lines keep working. Lines whose name isn't one of your crop types show "not linked" — Edit and pick the crop type to link them. Lines without a crop year are treated as last season's crop.

## 3. To check
Invoice a sale of last season's stock with the **prior crop year** on the sale line. It should appear in Sales on the matching line.
