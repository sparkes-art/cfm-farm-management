// modules/stocktake/seed-journal-pdf.js
// PDF record of a seed EOM journal: the journal, the month's stock position,
// how every figure was calculated, and the planting usage behind it.
//
// Built from the journal's saved workings (stock_journals.item_lines[].detail),
// so a posted journal's PDF always shows exactly what was posted.
// Uses jsPDF + jsPDF-AutoTable, loaded from cdnjs on first use.

const JSPDF_URL     = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
const AUTOTABLE_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js';

const INK = [26, 37, 53], MID = [80, 90, 105], HINT = [120, 128, 140], LINE = [220, 224, 230], HEAD = [241, 243, 246];

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load PDF library'));
    document.head.appendChild(s);
  });
}

async function getJsPDF() {
  if (!window.jspdf?.jsPDF) await loadScript(JSPDF_URL);
  const { jsPDF } = window.jspdf;
  if (!jsPDF.API.autoTable) await loadScript(AUTOTABLE_URL);
  return jsPDF;
}

// ── Formatting (plain ASCII-safe for the built-in PDF font) ───────────────
const num = (n, d = 0) => (n == null || isNaN(n)) ? '-' :
  (n < 0 ? '-' : '') + Math.abs(Number(n)).toLocaleString('en-AU', { minimumFractionDigits: d, maximumFractionDigits: d });
const kg   = (n, d = 1) => n == null || isNaN(n) ? '-' : `${num(n, Number.isInteger(+n) ? 0 : d)} kg`;
const aud  = (n, d = 2) => n == null || isNaN(n) ? '-' : (n < 0 ? '-$' : '$') + num(Math.abs(n), d);
const rate = n => n == null || isNaN(n) ? '-' : '$' + Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + '/kg';
const day  = d => d ? new Date(d + (d.length === 10 ? 'T00:00:00' : '')).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }) : '-';
const when = d => d ? new Date(d).toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '-';
const signedKg = n => n == null ? '-' : (n > 0 ? '+' : '') + kg(n);

/** Build the PDF document (exported for testing; jsPDF class passed in). */
export function buildJournalPdf(jsPDF, d) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const W = doc.internal.pageSize.getWidth(), M = 12;
  let y = M;

  const text = (t, x, yy, { size = 9, bold = false, color = INK, align = 'left' } = {}) => {
    doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(size); doc.setTextColor(...color);
    doc.text(String(t), x, yy, { align });
  };
  const heading = (t) => {
    if (y > 180) { doc.addPage(); y = M; }
    y += 4; text(t, M, y, { size: 11, bold: true }); y += 2;
    doc.setDrawColor(...INK); doc.setLineWidth(0.4); doc.line(M, y, W - M, y); y += 3;
  };
  const para = (t, { size = 8.5, color = MID } = {}) => {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(size); doc.setTextColor(...color);
    const lines = doc.splitTextToSize(String(t), W - 2 * M);
    if (y + lines.length * 4 > 195) { doc.addPage(); y = M; }
    doc.text(lines, M, y + 3); y += lines.length * 3.8 + 2;
  };
  const table = (head, body, opts = {}) => {
    doc.autoTable({
      startY: y, head: [head], body, margin: { left: M, right: M },
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 8, cellPadding: 1.6, textColor: INK, lineColor: LINE, lineWidth: 0.15, overflow: 'linebreak' },
      headStyles: { fillColor: HEAD, textColor: MID, fontStyle: 'bold', fontSize: 7.5 },
      ...opts,
    });
    y = doc.lastAutoTable.finalY + 4;
  };

  const posted = d.status === 'posted';

  // ── Header ─────────────────────────────────────────────────────────────
  if (d.logo) {
    // assets/logo-dark.png is 321 x 82 px
    try { doc.addImage(d.logo, 'PNG', M, y, 44, 44 * 82 / 321); }
    catch { text('Customised Farm Management', M, y + 3, { size: 8, color: HINT }); }
  } else {
    text('Customised Farm Management', M, y + 3, { size: 8, color: HINT });
  }
  text(`Generated ${when(new Date().toISOString())}${d.preparedBy ? ' by ' + d.preparedBy : ''}`, W - M, y + 3, { size: 8, color: HINT, align: 'right' });
  y += d.logo ? 19 : 10;
  text(`Seed EOM Journal - ${d.farmName} - ${d.label}`, M, y, { size: 16, bold: true });
  y += 6;
  const status = posted
    ? (d.postedVia === 'xero' ? `Pushed to Xero as a draft manual journal on ${when(d.postedAt)}` : `Entered in Xero manually; locked on ${when(d.postedAt)}`)
      + (d.postedBy ? ` by ${d.postedBy}` : '')
    : 'DRAFT - not yet posted';
  text(status, M, y, { size: 9.5, bold: true, color: posted ? [21, 128, 61] : [180, 83, 9] });
  y += 5;
  const meta = [
    ['Period', `${day(d.periodStart)} to ${day(d.periodEnd)}`],
    ['Journal date', day(d.journalDate)],
    ['Narration', d.narration],
    ['Physical count finalised', when(d.countFinalisedAt) + (d.countFinalisedBy ? ` by ${d.countFinalisedBy}` : '')],
    ...(d.draftedBy ? [['Journal drafted by', d.draftedBy]] : []),
    ...(posted && d.postedBy ? [[d.postedVia === 'xero' ? 'Pushed to Xero by' : 'Marked as entered by', d.postedBy]] : []),
    ...(d.xeroId ? [['Xero manual journal ID', d.xeroId]] : []),
    ['Tax', 'All lines BAS Excluded'],
    ...(d.recalculatedAt ? [['Workings', `Rebuilt from stock records on ${when(d.recalculatedAt)} - this journal was saved before workings were stored with it`]] : []),
  ];
  meta.forEach(([k, v]) => { text(k, M, y + 3, { size: 8.5, color: HINT }); text(v, M + 45, y + 3, { size: 8.5 }); y += 4.4; });
  if (!posted) {
    doc.setTextColor(230, 230, 230); doc.setFont('helvetica', 'bold'); doc.setFontSize(60);
    doc.text('DRAFT', W / 2, 120, { align: 'center', angle: 20 });
  }

  // ── 1. Journal ───────────────────────────────────────────────────────
  heading('1. Journal');
  const lines = d.lines || [];
  const totDr = lines.reduce((s, l) => s + (+l.debit || 0), 0);
  const totCr = lines.reduce((s, l) => s + (+l.credit || 0), 0);
  table(['Account', 'Account name', 'Description', 'Debit', 'Credit'], [
    ...lines.map(l => [l.account_code || '-', l.account_name || '', l.description, l.debit ? aud(l.debit) : '', l.credit ? aud(l.credit) : '']),
    [{ content: 'Total', colSpan: 3, styles: { fontStyle: 'bold' } }, { content: aud(totDr), styles: { fontStyle: 'bold' } }, { content: aud(totCr), styles: { fontStyle: 'bold' } }],
  ], { columnStyles: { 0: { cellWidth: 20 }, 1: { cellWidth: 55 }, 3: { halign: 'right', cellWidth: 30 }, 4: { halign: 'right', cellWidth: 30 } } });

  // ── 2. Stock position by variety ─────────────────────────────────────
  heading('2. Stock position by variety');
  const items = [...(d.items || [])].sort((a, b) => (a.group || '').localeCompare(b.group || '') || (a.name || '').localeCompare(b.name || ''));
  const rowsPos = items.map(it => {
    const w = it.detail || {};
    const r = it.summary_only ? it.closing_rate : it.rate;
    return [
      it.name, it.group || '',
      kg(w.opening?.kg), aud(w.opening?.value, 0),
      w.in_kg ? '+' + kg(w.in_kg) : '-', w.out_kg ? '-' + kg(w.out_kg) : '-',
      kg(w.closing_kg), w.count_kg != null ? kg(w.count_kg) : '-',
      it.variance_kg ? signedKg(it.variance_kg) : '-',
      rate(r), aud(r != null ? (w.closing_kg + (it.variance_kg || 0)) * r : null, 0),
    ];
  });
  const sum = f => items.reduce((s, it) => s + (f(it) || 0), 0);
  table(['Variety', 'Group', 'Opening', 'Opening $', 'In', 'Out', 'System closing', 'Counted', 'Variance', 'Rate', 'Closing $ (counted)'], [
    ...rowsPos,
    [{ content: 'Total', colSpan: 2, styles: { fontStyle: 'bold' } },
      kg(sum(i => i.detail?.opening?.kg)), aud(sum(i => i.detail?.opening?.value), 0),
      '+' + kg(sum(i => i.detail?.in_kg)), '-' + kg(sum(i => i.detail?.out_kg)),
      kg(sum(i => i.detail?.closing_kg)), '', signedKg(sum(i => i.variance_kg)), '',
      aud(sum(i => { const r = i.summary_only ? i.closing_rate : i.rate; return r != null ? ((i.detail?.closing_kg || 0) + (i.variance_kg || 0)) * r : 0; }), 0)].map(c => typeof c === 'string' ? { content: c, styles: { fontStyle: 'bold' } } : c),
  ], { columnStyles: Object.fromEntries([2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => [i, { halign: 'right' }])) });
  para('Opening = all movements dated before the first day of the month. In / Out = movements dated in the month. System closing = Opening + In - Out. Counted = the finalised physical count. Variance = Counted - System closing. Closing $ is the counted quantity at the month-end rate.');

  // ── 3. How the figures are calculated ────────────────────────────────
  heading('3. How the figures are calculated');
  para('Rate ($/kg): weighted average cost of every costed inflow up to the last day of the month - opening stock at its opening cost, plus each delivery at its own invoice cost (ex GST). Inflows with no cost on file are left out of the average. Any rate changed by hand before posting is marked "Edited" below.');
  para('Seed used in planting: the kg taken by closed planting sessions in the month, dated by the planting rows (a session that crosses a month end is split by hectares). Value = kg used x rate. Debited to the seed expense account for the variety\'s group (Cotton / Grass / Other) and credited to seed inventory.');
  para('Stocktake variance: counted kg - system closing kg. Value = variance kg x rate. A shortfall debits the stocktake variance account and credits seed inventory; a surplus does the reverse. On posting, a stock adjustment for the variance is written to the ledger dated the last day of the month, so next month opens at the counted quantity.');

  // ── 4. Workings by variety ───────────────────────────────────────────
  heading('4. Workings by variety');
  items.filter(it => !it.summary_only).forEach(it => {
    const w = it.detail || {};
    if (y > 160) { doc.addPage(); y = M; }
    text(`${it.name}`, M, y + 3, { size: 10, bold: true });
    const nameW = doc.getTextWidth(it.name);   // measured at the 10pt just used
    text(`${it.group || ''} seed`, M + nameW + 4, y + 3, { size: 8.5, color: HINT });
    y += 6;

    // Rate derivation
    const inflows = w.rate_inflows || [];
    const costed = inflows.filter(f => f.cost != null);
    const cKg = costed.reduce((s, f) => s + f.kg, 0), cVal = costed.reduce((s, f) => s + f.value, 0);
    text('Rate derivation', M, y + 2, { size: 8.5, bold: true, color: MID }); y += 3;
    table(['Date', 'Inflow', 'Ref', 'Cost source', 'kg', '$/kg', 'Value'], [
      ...inflows.map(f => [day(f.date), f.type, f.ref || '', f.source, kg(f.kg), f.cost != null ? rate(f.cost) : 'excluded', f.value != null ? aud(f.value) : '-']),
      [{ content: 'Weighted average', colSpan: 4, styles: { fontStyle: 'bold' } },
        { content: kg(cKg), styles: { fontStyle: 'bold' } },
        { content: cKg ? rate(cVal / cKg) : '-', styles: { fontStyle: 'bold' } },
        { content: aud(cVal), styles: { fontStyle: 'bold' } }],
    ], { columnStyles: { 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } } });
    const excluded = inflows.filter(f => f.cost == null);
    if (excluded.length) {
      para(`Note: ${kg(excluded.reduce((s, f) => s + f.kg, 0))} (${excluded.map(f => f.type.toLowerCase()).join(', ')}) had no cost on file and is left out of the average. Record its cost to include it.`, { color: [180, 83, 9] });
    }
    const edited = it.rate_basis && /edited/i.test(it.rate_basis);
    para(`Rate used: ${rate(it.rate)}${edited ? ` - EDITED before posting (calculated rate was ${rate(it.default_rate)})` : ` (${it.rate_basis || 'weighted average'})`}.`, { color: edited ? [180, 83, 9] : MID });

    // Movements in the month
    text('Movements in the month', M, y + 2, { size: 8.5, bold: true, color: MID }); y += 3;
    const mv = w.movements || [];
    table(['Date', 'Type', 'Detail', 'kg', '$/kg', 'Running kg'], (() => {
      let run = w.opening?.kg || 0;
      const body = [[day(w.opening?.as_at), 'Opening', 'Balance brought forward', kg(w.opening?.kg), w.opening?.rate != null ? rate(w.opening.rate) : '', kg(run)]];
      mv.forEach(m => { run += m.kg; body.push([day(m.date), m.type, m.detail || '', signedKg(m.kg), m.cost != null ? rate(m.cost) : '', kg(run)]); });
      body.push([{ content: day(d.periodEnd), styles: { fontStyle: 'bold' } }, { content: 'System closing', styles: { fontStyle: 'bold' } }, '', '', '', { content: kg(w.closing_kg), styles: { fontStyle: 'bold' } }]);
      return body;
    })(), { columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } } });

    // Calculations
    const calc = [];
    if (it.used_kg) calc.push(['Seed used in planting', `${kg(it.used_kg)} x ${rate(it.rate)}`, aud(it.usage_value)]);
    if (w.count_kg != null) calc.push(['Physical count', `Counted ${kg(w.count_kg)} vs system ${kg(w.closing_kg)}`, '']);
    if (it.variance_kg) calc.push([it.variance_kg < 0 ? 'Stocktake shortfall' : 'Stocktake surplus', `${signedKg(it.variance_kg)} x ${rate(it.rate)}`, aud(it.variance_value)]);
    if (calc.length) {
      text('Calculation', M, y + 2, { size: 8.5, bold: true, color: MID }); y += 3;
      table(['Item', 'Working', 'Value'], calc, { columnStyles: { 0: { cellWidth: 55 }, 2: { halign: 'right', cellWidth: 35 } } });
    }
    y += 2;
  });

  // ── 5. Planting usage ────────────────────────────────────────────────
  const plantings = [];
  items.forEach(it => (it.detail?.movements || []).forEach(m => { if (m.planting) plantings.push({ variety: it.name, date: m.date, p: m.planting }); }));
  if (plantings.length) {
    heading('5. Planting usage in the month');
    table(['Field', 'Operations variety', 'Stock variety', 'Planted', 'Ha', 'Bags', 'kg/bag', 'kg', 'kg/ha'],
      plantings.map(x => [
        x.p.field || '-', x.p.variety || '-', x.variety,
        x.p.first_date ? (x.p.first_date === x.p.last_date ? day(x.p.first_date) : `${day(x.p.first_date)} - ${day(x.p.last_date)}`) : day(x.date),
        x.p.ha ? num(x.p.ha, 2) : '-', x.p.bags != null ? num(x.p.bags, x.p.bags % 1 ? 2 : 0) : '-',
        x.p.kg_per_bag ?? '-', kg(x.p.kg), x.p.kg_per_ha != null ? num(x.p.kg_per_ha, 2) : '-',
      ]),
      { columnStyles: Object.fromEntries([4, 5, 6, 7, 8].map(i => [i, { halign: 'right' }])) });
  }

  // ── Page footer ──────────────────────────────────────────────────────
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    text(`${d.farmName} - Seed EOM Journal - ${d.label}${posted ? '' : ' - DRAFT'}`, M, 205, { size: 7.5, color: HINT });
    text(`Page ${i} of ${pages}`, W - M, 205, { size: 7.5, color: HINT, align: 'right' });
  }
  return doc;
}

/** Build and download the PDF in the browser. */
async function loadLogo() {
  try {
    const res = await fetch('/assets/logo-dark.png');
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(null); fr.readAsDataURL(blob); });
  } catch { return null; }
}

export async function downloadJournalPdf(d) {
  const [jsPDF, logo] = await Promise.all([getJsPDF(), loadLogo()]);
  const doc = buildJournalPdf(jsPDF, { ...d, logo });
  doc.save(d.fileName || 'Seed_EOM_Journal.pdf');
}
