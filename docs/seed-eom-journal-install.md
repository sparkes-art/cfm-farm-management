# Seed EOM Journal — install guide

**What you'll have at the end:** an **EOM Journal** button on the Seed Stocktake page that builds the
month-end seed journal from the finalised physical count, lets you check and adjust the $/kg rates,
and either pushes it into Xero as a **draft** manual journal or exports a CSV you import yourself.

**Time:** about 5 minutes per farm.

> **Blocker to know upfront:** pushing straight into Xero needs one extra Xero permission
> (`accounting.manualjournals`). Every farm that's already connected has to **reconnect Xero once**
> (Step 3). Until you do, use **Export CSV for Xero**, which works without any Xero change.

---

## Pre-flight check (30 seconds)

In the Supabase SQL editor for **cfm-prod**, paste and **Run**:

```sql
select
  (select count(*) from information_schema.tables where table_name = 'stock_journals')  as journals_installed,
  (select count(*) from pg_proc where proname = 'set_updated_at')                       as trigger_fn_exists,
  (select count(*) from pg_proc where proname = 'can_write')                            as rls_helpers_exist;
```

| Column | Good result | If not |
|---|---|---|
| `journals_installed` | `0` | Already installed — skip Step 1 |
| `trigger_fn_exists` | `1` | Run migration `035_harvest_records.sql` first (it creates this function) |
| `rls_helpers_exist` | `1` | Stop and tell Claude |

---

## Step 1 — Create the journal table (1 minute)

Open **`migrations/037_stock_journals.sql`**, copy all of it into a **new query**, and **Run**.

**Expected:** `Success. No rows returned`.

**Check:**

```sql
select count(*) from stock_journals;
```

Expected: **0**.

---

## Step 2 — Deploy (automatic)

The code is already pushed to GitHub, and Netlify deploys it in about a minute. Hard-refresh the app
(Ctrl/Cmd + Shift + R).

---

## Step 3 — Reconnect Xero, once per farm (1 minute each)

1. **Settings → Farm Settings → Xero → Reconnect**.
2. Xero's consent screen will now list **manual journals** and **balance sheet** access as well as
   invoices. Approve it. (Journals are for pushing the EOM journal; the balance sheet is for the
   **Xero check** row on the seed page, which compares the system's closing seed value with your
   Seed on Hand account.)
3. Make sure the right organisation is selected (e.g. the Blackbull org for Blackbull).

**Expected:** you land back in the app and the farm shows as connected.

Invoice pushing is not affected. The same connection just gains journal access.

---

## Step 4 — First journal (2 minutes)

1. **Stocktake → Seed**, pick the month in the period selector.
2. The physical count for that month must be **finalised**. The EOM Journal button stays greyed out
   until it is.
3. Click **📄 EOM Journal**.
4. **Xero accounts:** pick the seed inventory account, the expense account for each seed group used,
   and the stocktake variance account. They're saved as that farm's defaults, so you only do this once.
5. **Workings by variety:** check each $/kg rate. The default is a weighted average of the opening
   stock cost and every invoiced delivery up to month end. Change any rate if needed; it's marked
   *Edited*.
6. Check the journal shows **✓ balances**.
7. Choose one:
   - **Push to Xero as draft →**: creates a **draft** manual journal in Xero for the accounts team to
     review and post.
   - **Export CSV for Xero**: download and import in Xero (*Accounting → Manual Journals → Import*).
     Then come back and click **Mark as entered in Xero**.
   - **Save draft**: keep working on it later.

**Expected after posting:** the header button changes to **✓ EOM Journal posted**, and the journal is
locked for that month.

---

## What posting does to stock

If the count found a difference (e.g. counted 887.5 kg, system said 900 kg), posting writes a
**stock adjustment** dated the last day of the month, so the system quantity matches the count going
into next month. If the Xero push fails, those adjustments are removed again automatically.

## What the journal contains

| Line | Debit | Credit |
|---|---|---|
| Seed used in planting (per seed group) | Seed expense — Cotton / Grass / Other | Seed inventory |
| Count shortfall | Stocktake variance | Seed inventory |
| Count surplus | Seed inventory | Stocktake variance |

All lines are **BAS Excluded**. The journal date is the last day of the month.

---

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| "EOM journals need migration 037 run in Supabase first" | Step 1 not done | Run Step 1 |
| EOM Journal button greyed out | Count for that month not finalised | Finish and finalise the physical stocktake |
| "Xero has not given CFM permission to create journals" | Farm not reconnected since this update | Step 3 |
| "Xero is not connected for this farm" | No Xero connection | Connect in Farm Settings, or use CSV export |
| "Every variety needs a $/kg rate" | No invoice cost on file for a variety | Type the rate in the red-outlined box |
| "Xero rejected the journal: Account code … is not a valid code" | Account archived or wrong org | Pick a different account, check the right org is connected |
| Amber note about unallocated planting usage | A closed planting session isn't linked to a seed variety | Allocate it on the seed page, then reopen the journal |
| "Could not write the stock adjustments" | The stock period is locked | Reopen the period (accounting role), then post |
| Account dropdowns are text boxes | Xero not connected | Type the codes. They still save as defaults |
