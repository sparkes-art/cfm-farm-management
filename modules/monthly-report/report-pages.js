// modules/monthly-report/report-pages.js
// Draws the Monthly Report as A4 landscape pages (1123 × 794 px = 297 × 210 mm).
// Same markup for the in-app preview and the exported PDF, so what you see is what prints.
// Styling follows the agreed mockup: navy #1A2535, green #2F6B4F, amber #D4A24C,
// Space Grotesk headings, Inter text.

import { monthLabel, monthShort } from './report-data.js?v=1797110000000';

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n0 = v => v == null || isNaN(v) ? '–' : Math.round(v).toLocaleString('en-AU');
const n1 = v => v == null || isNaN(v) ? '–' : (+v).toLocaleString('en-AU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const money = v => v == null || isNaN(v) ? '–' : (Math.abs(v) >= 10000 ? `${v < 0 ? '−' : ''}$${Math.round(Math.abs(v) / 1000).toLocaleString('en-AU')}k` : `${v < 0 ? '−' : ''}$${Math.round(Math.abs(v)).toLocaleString('en-AU')}`);
const signed = (v, f) => v == null || isNaN(v) ? '–' : (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v));
const fmtDate = d => d ? new Date(d + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : '';
const para = t => esc(t || '').split(/\n{2,}/).filter(Boolean).map(p => `<p class="rp-p">${p.replace(/\n/g, '<br>')}</p>`).join('');

export const PAGE_CSS = `
.rp-page{width:1123px;height:794px;box-sizing:border-box;padding:36px 48px 64px;background:#FFFFFF;font-family:Inter,Arial,sans-serif;color:#1A2535;display:flex;flex-direction:column;gap:14px;position:relative;overflow:hidden;font-variant-numeric:tabular-nums}
.rp-page *{box-sizing:border-box}
.rp-head{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #D9D6CC;padding-bottom:10px}
.rp-head img{width:110px;height:28px;object-fit:contain}
.rp-head span{font-size:12px;color:#5B6472}
.rp-foot{position:absolute;left:48px;right:48px;bottom:24px;display:flex;justify-content:space-between;border-top:1px solid #D9D6CC;padding-top:8px;font-size:11.5px;color:#5B6472}
.rp-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:36px;flex:1;min-height:0}
.rp-col{display:flex;flex-direction:column;gap:12px;min-width:0}
.rp-h2{margin:0;font-family:'Space Grotesk',Arial,sans-serif;font-size:20px;font-weight:700}
.rp-h2.gap{margin-top:6px}
.rp-p{margin:0;font-size:13.5px;line-height:1.55}
.rp-note{margin:0;font-size:12px;line-height:1.5;color:#4A5568}
.rp-label{font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#2F6B4F}
.rp-t{width:100%;border-collapse:separate;border-spacing:0;font-size:12px}
.rp-t th,.rp-t td{padding:6px 7px;border-bottom:1px solid #D9D6CC;text-align:left;vertical-align:top}
.rp-t thead th{font-size:10.5px;font-weight:600;color:#4A5568;border-bottom:1.5px solid #1A2535}
.rp-t tbody tr:last-child td,.rp-t tbody tr:last-child th{border-bottom:1.5px solid #1A2535}
.rp-t tfoot th,.rp-t tfoot td{border-bottom:0;font-weight:700}
.rp-t tbody th{font-weight:500}
.rp-t .r{text-align:right}
.rp-t.tight th,.rp-t.tight td{padding:4px 7px}
.rp-sub{font-size:11px;color:#5B6472}
.rp-tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.rp-tile{border:1px solid #D9D6CC;border-radius:6px;padding:8px 10px;display:flex;flex-direction:column;gap:2px}
.rp-tile .k{font-size:11.5px;color:#4A5568}
.rp-tile .v{font-family:'Space Grotesk',Arial,sans-serif;font-size:19px;font-weight:700}
.rp-tile .s{font-size:11px;color:#4A5568}
.rp-tile.dark{background:#1A2535;border-color:#1A2535;color:#F5F4EF}.rp-tile.dark .k,.rp-tile.dark .s{color:#C9D3DE}
.rp-tile.green{background:#2F6B4F;border-color:#2F6B4F;color:#F5F4EF}.rp-tile.green .k,.rp-tile.green .s{color:#D7E8DE}
.rp-tile.line{border:1.5px solid #1A2535}
.rp-quote{border-left:3px solid #2F6B4F;padding:2px 0 2px 12px;display:flex;flex-direction:column;gap:4px}
.rp-quote span:first-child{font-size:13px;line-height:1.5;font-style:italic}
.rp-quote span:last-child{font-size:12px;color:#4A5568}
.rp-agro{display:flex;flex-direction:column;gap:8px;background:#F4F6F2;border-radius:6px;padding:12px 14px}
.rp-agro .t{font-size:13px;line-height:1.5}
.rp-agro .w{font-size:12px;color:#4A5568}
.rp-econ-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 28px}.rp-econ{display:flex;flex-direction:column;gap:6px;min-width:0}.rp-econ-h{display:flex;align-items:baseline;justify-content:space-between;gap:10px;border-bottom:2px solid #1A2535;padding-bottom:4px}.rp-econ-h b{font-size:14px}.rp-econ-h span{font-size:10.5px;color:#6B7686}.rp-econ .rp-t th,.rp-econ .rp-t td{font-size:11.5px;padding:3px 7px}.rp-econ .rp-sub{display:inline;margin-left:4px}.rp-econ-tot th,.rp-econ-tot td{font-weight:700;border-top:1.5px solid #1A2535}
.rp-bom{display:flex;flex-direction:column;gap:3px;margin-top:8px;padding:8px 10px;border-left:3px solid #8A94A6;background:#F7F6F1}.rp-bom ul{margin:0;padding-left:15px;font-size:11.5px;line-height:1.4;color:#1A2535}.rp-bom li{margin:1px 0}
.rp-obar{display:flex;flex-direction:column;gap:4px}
.rp-obar .row{display:flex;justify-content:space-between;font-size:12.5px}
.rp-obar .bar{height:10px;background:#E9E6DC;border-radius:5px;overflow:hidden}
.rp-obar .bar div{height:100%;background:#2F6B4F}
.rp-photo{display:flex;flex-direction:column;gap:6px}
.rp-photo img{width:100%;object-fit:cover;border-radius:4px}
.rp-photo span{font-size:12px;color:#4A5568}
.rp-legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#4A5568}
.rp-legend span{display:flex;align-items:center;gap:6px}
`;

// ── Charts ─────────────────────────────────────────────────────────────────
function rainChart(chart, W = 497) {
  // Monthly bars (this year dark, long-term average light) on the left scale, plus
  // cumulative season-to-date lines on the right scale: actual (solid) and long-term average (dashed).
  const H = 150, top = 14, base = 120, R = 40;           // R = room for the right-hand axis
  const PW = W - R;
  const max = Math.max(1, ...chart.map(c => Math.max(c.rain || 0, c.lta || 0)));
  const sc = (base - top - 8) / max;
  const slot = PW / Math.max(1, chart.length);
  const bw = Math.min(20, slot / 2 - 6);
  let ca = 0, cl = 0;
  const cum = chart.map(c => { if (c.rain != null) ca += c.rain; if (c.lta != null) cl += c.lta;
    return { a: c.rain != null ? ca : null, l: c.lta != null ? cl : null }; });
  const cmax = Math.max(1, ...cum.map(c => Math.max(c.a || 0, c.l || 0)));
  const cy = v => base - (v / cmax) * (base - top);
  const cx = i => slot * i + slot / 2;
  const parts = chart.map((c, i) => {
    const x = cx(i);
    const ha = Math.max(c.rain ? 1 : 0, (c.rain || 0) * sc), hb = Math.max(c.lta ? 1 : 0, (c.lta || 0) * sc);
    return `<rect x="${(x - bw - 1).toFixed(1)}" y="${(base - ha).toFixed(1)}" width="${bw}" height="${ha.toFixed(1)}" fill="#1A2535"/>`
      + `<rect x="${(x + 1).toFixed(1)}" y="${(base - hb).toFixed(1)}" width="${bw}" height="${hb.toFixed(1)}" fill="#B8C9BE"/>`
      + `<text x="${x.toFixed(1)}" y="${base + 16}">${c.label}</text>`;
  }).join('');
  const line = (key, attrs) => {
    const pts = cum.map((c, i) => c[key] != null ? `${cx(i).toFixed(1)},${cy(c[key]).toFixed(1)}` : null).filter(Boolean);
    return pts.length > 1 ? `<polyline points="${pts.join(' ')}" fill="none" ${attrs}/>` : '';
  };
  const lastA = [...cum].reverse().findIndex(c => c.a != null), lastL = [...cum].reverse().findIndex(c => c.l != null);
  const iA = lastA < 0 ? -1 : cum.length - 1 - lastA, iL = lastL < 0 ? -1 : cum.length - 1 - lastL;
  // End labels on the right axis, nudged apart if they would overlap
  let yA = iA >= 0 ? cy(cum[iA].a) : null, yL = iL >= 0 ? cy(cum[iL].l) : null;
  if (yA != null && yL != null && Math.abs(yA - yL) < 12) { if (yA <= yL) { yA -= (12 - (yL - yA)) / 2; yL = yA + 12; } else { yL -= (12 - (yA - yL)) / 2; yA = yL + 12; } }
  const ends = (yA != null ? `<circle cx="${cx(iA).toFixed(1)}" cy="${cy(cum[iA].a).toFixed(1)}" r="3" fill="#2F6B4F"/><text x="${PW + 4}" y="${(yA + 4).toFixed(1)}" fill="#2F6B4F" font-weight="700" text-anchor="start">${Math.round(cum[iA].a)}</text>` : '')
    + (yL != null ? `<text x="${PW + 4}" y="${(yL + 4).toFixed(1)}" fill="#6B7686" text-anchor="start">${Math.round(cum[iL].l)}</text>` : '');
  const label = chart.map((c, i) => `${c.label} ${c.rain == null ? 'no data' : Math.round(c.rain)} vs ${c.lta == null ? 'no average' : Math.round(c.lta)}`).join(', ')
    + (iA >= 0 ? `. Season to date ${Math.round(cum[iA].a)} mm` : '') + (iL >= 0 ? ` against an average of ${Math.round(cum[iL].l)} mm` : '');
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Monthly rainfall this season against long-term average, with cumulative totals: ${esc(label)}">
<line x1="0" y1="${base}" x2="${PW}" y2="${base}" stroke="#9AA5B4"/>
<g font-family="Inter, Arial, sans-serif" font-size="11" fill="#4A5568" text-anchor="middle">${parts}</g>
${line('l', 'stroke="#6B7686" stroke-width="1.5" stroke-dasharray="4 3"')}
${line('a', 'stroke="#2F6B4F" stroke-width="2.2" stroke-linejoin="round"')}
<g font-family="Inter, Arial, sans-serif" font-size="10.5">${ends}</g></svg>`;
}

// Contract dots coloured by crop year: this season gold, earlier years blue then grey, later teal
const cyColor = (cy, season) => {
  if (!cy || cy === season) return { fill: '#D4A24C', stroke: '#5C3D0A' };
  const d = parseInt(cy) - parseInt(season);
  if (d === -1) return { fill: '#5B84C4', stroke: '#24406E' };
  if (d < -1) return { fill: '#A3ACBA', stroke: '#5A6372' };
  return { fill: '#3FA79A', stroke: '#1E5F57' };
};
function priceChart(ch, W = 497, H = 190) {
  const x0 = 44, x1 = W - 51, y0 = 12, y1 = H - 34;
  const pts = ch.series;
  const vals = [...pts.map(p => p.v), ...ch.contracts.map(c => c.p), ch.avg, ch.budget].filter(v => v != null && !isNaN(v));
  if (!vals.length) return '';
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const padv = Math.max(1, (hi - lo) * 0.12); lo -= padv; hi += padv;
  const step = Math.pow(10, Math.floor(Math.log10((hi - lo) / 3)));
  const tick = [1, 2, 5, 10].map(m => m * step).find(s => (hi - lo) / s <= 5) || step * 10;
  const dates = [...pts.map(p => p.d), ...ch.contracts.map(c => c.d)].filter(Boolean).sort();
  // Fixed window (six months to the report month end) when given, so the axis doesn't shrink to the data
  const d0 = new Date((ch.from || dates[0]) + 'T00:00:00').getTime();
  const d1 = Math.max(d0 + 864e5, new Date((ch.to || dates[dates.length - 1]) + 'T00:00:00').getTime());
  const X = d => x0 + (x1 - x0) * (new Date(d + 'T00:00:00').getTime() - d0) / (d1 - d0);
  const Y = v => y1 - (y1 - y0) * (v - lo) / (hi - lo);
  const g = [];
  for (let t = Math.ceil(lo / tick) * tick; t <= hi; t += tick) g.push(`<line x1="${x0}" y1="${Y(t).toFixed(1)}" x2="${x1}" y2="${Y(t).toFixed(1)}" stroke="#E4E2D9"/><text x="${x0 - 6}" y="${(Y(t) + 4).toFixed(1)}" text-anchor="end">$${Math.round(t)}</text>`);
  const mStart = new Date(d0); mStart.setDate(1); mStart.setMonth(mStart.getMonth() + 1);
  for (let m = new Date(mStart); m.getTime() <= d1; m.setMonth(m.getMonth() + 1)) {
    const d = m.toISOString().slice(0, 10), x = X(d);
    if (x < x0 + 30) continue;
    g.push(`<line x1="${x.toFixed(1)}" y1="${y1}" x2="${x.toFixed(1)}" y2="${y1 + 4}" stroke="#9AA5B4"/><text x="${(x + 4).toFixed(1)}" y="${y1 + 18}">${m.toLocaleDateString('en-AU', { month: 'short' })}</text>`);
  }
  g.push(`<line x1="${x0}" y1="${y1}" x2="${x1}" y2="${y1}" stroke="#9AA5B4"/>`);
  const halo = 'stroke="#FFFFFF" stroke-width="3" paint-order="stroke"';
  // Put each line label where no contract dot sits on it: try the left end, right end, then along the line
  const lbl = (v, dy, fill, text) => {
    const w = text.length * 7.2 + 6, y = Y(v) + dy;
    const clear = left => !ch.contracts.some(c => {
      if (!c.d) return false;
      const cx = X(c.d), cy = Y(c.p), r = 16;
      return cx + r > left && cx - r < left + w && Math.abs(cy - (y - 4)) < r + 6;
    }) && !(pts.length && pts.some(p => { const px = X(p.d); return px > left && px < left + w && Math.abs(Y(p.v) - (y - 4)) < 5; }) && false);
    const spots = [x0 + 4, x1 - 4 - w, ...[0.25, 0.5, 0.75, 0.15, 0.6, 0.85].map(f => x0 + (x1 - x0 - w) * f)];
    const left = spots.find(clear) ?? x0 + 4;
    return `<text x="${left.toFixed(1)}" y="${y.toFixed(1)}" fill="${fill}" font-weight="600" ${halo}>${text}</text>`;
  };
  g.push(`<text x="${x0 + 4}" y="${y1 + 18}">${new Date(d0).toLocaleDateString('en-AU', { month: 'short' })}</text>`);
  if (ch.avg) g.push(`<line x1="${x0}" y1="${Y(ch.avg).toFixed(1)}" x2="${x1}" y2="${Y(ch.avg).toFixed(1)}" stroke="#2F6B4F" stroke-width="1.5" stroke-dasharray="5 4"/>${lbl(ch.avg, -5, '#2F6B4F', `Our average $${Math.round(ch.avg)}`)}`);
  if (ch.budget) g.push(`<line x1="${x0}" y1="${Y(ch.budget).toFixed(1)}" x2="${x1}" y2="${Y(ch.budget).toFixed(1)}" stroke="#7A3E9D" stroke-width="1.5" stroke-dasharray="1.5 3.5" stroke-linecap="round"/>${lbl(ch.budget, 14, '#7A3E9D', `Budget $${Math.round(ch.budget)}`)}`);
  if (pts.length > 1) {
    // Earlier crop-year stretch (before this season's crop was quoted): lighter dashed line
    const fb = pts.filter(p => p.fb), cur = pts.filter(p => !p.fb);
    if (fb.length > 1) g.push(`<polyline points="${fb.map(p => `${X(p.d).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="#8A94A6" stroke-width="1.4" stroke-dasharray="4 3"/>`);
    if (cur.length > 1) g.push(`<polyline points="${cur.map(p => `${X(p.d).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="#1A2535" stroke-width="1.6"/>`);
    const last = pts[pts.length - 1];
    g.push(`<circle cx="${X(last.d).toFixed(1)}" cy="${Y(last.v).toFixed(1)}" r="3" fill="#1A2535"/><text x="${(X(last.d) + 6).toFixed(1)}" y="${(Y(last.v) + 4).toFixed(1)}" fill="#1A2535" font-weight="600">$${Math.round(last.v)}</text>`);
  }
  ch.contracts.forEach(c => {
    if (!c.d) return;
    const r = 4 + Math.sqrt(c.q) / 6;
    g.push(`<circle cx="${X(c.d).toFixed(1)}" cy="${Y(c.p).toFixed(1)}" r="${Math.min(14, r).toFixed(1)}" fill="${cyColor(c.cy, ch.season).fill}" stroke="${cyColor(c.cy, ch.season).stroke}" stroke-width="1.2"/><text x="${X(c.d).toFixed(1)}" y="${(Y(c.p) + Math.min(14, r) + 13).toFixed(1)}" text-anchor="middle" fill="#3D2806">${n0(c.q)} ${esc(ch.unit)}</text>`);
  });
  const aria = `${ch.commodity} daily market price with our ${ch.contracts.length} contracts${ch.avg ? `, average contract price ${Math.round(ch.avg)}` : ''}${ch.budget ? `, budget ${Math.round(ch.budget)}` : ''}`;
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}"><g font-family="Inter, Arial, sans-serif" font-size="11" fill="#4A5568">${g.join('')}</g></svg>`;
}

// ── Building blocks ────────────────────────────────────────────────────────
const tile = (k, v, s = '', cls = '') => `<div class="rp-tile ${cls}"><span class="k">${k}</span><span class="v">${v}</span>${s ? `<span class="s">${s}</span>` : ''}</div>`;
const on = (c, key) => c?.[key]?.include !== false;

function changesTable(rows, month) {
  if (!rows.length) return '';
  const pm = monthShort(prevMonthOf(month));
  const f = (v, r) => v == null ? '–' : r.u === '$' ? money(v) : `${r.dp ? n1(v) : n0(v)} ${r.u}`;
  const d = r => r.a == null || r.b == null ? '–' : r.u === '$' ? signed(r.b - r.a, money) : signed(r.b - r.a, v => `${r.dp ? n1(v) : n0(v)} ${r.u}`);
  return `<div style="display:flex;flex-direction:column;gap:6px"><span class="rp-label">What changed this month</span>
<table class="rp-t tight"><thead><tr><th scope="col" style="width:46%">Measure</th><th scope="col" class="r" style="width:18%">${pm}</th><th scope="col" class="r" style="width:18%">${monthShort(month)}</th><th scope="col" class="r" style="width:18%">Change</th></tr></thead>
<tbody>${rows.map(r => `<tr><th scope="row">${esc(r.k)}</th><td class="r">${f(r.a, r)}</td><td class="r">${f(r.b, r)}</td><td class="r"${r.flag ? ' style="font-weight:700"' : ''}>${d(r)}</td></tr>`).join('')}</tbody></table></div>`;
}
function prevMonthOf(m) { const [y, mm] = m.split('-').map(Number); return mm === 1 ? `${y - 1}-12` : `${y}-${String(mm - 1).padStart(2, '0')}`; }

// ── Pages ──────────────────────────────────────────────────────────────────
export function renderPages({ farm, month, content = {}, data, logo = '/assets/logo-dark.png' }) {
  const c = content;
  const M = monthLabel(month);
  const loc = farm.settings?.locationLabel || farm.settings?.weather?.locationLabel || '';
  const head = `<div class="rp-head"><img src="${logo}" alt="Customised Farm Management"><span>${esc(farm.name)} · ${M}</span></div>`;
  const pages = [];
  const page = (body, cover = false) => pages.push({ body, cover });
  const cols = (l, r) => `<div class="rp-cols"><div class="rp-col">${l}</div><div class="rp-col">${r}</div></div>`;

  // 1 · Summary
  const cover = c.summary?.cover;
  page(cols(`<img src="${logo}" alt="Customised Farm Management" style="width:140px;height:36px;object-fit:contain">
<div style="display:flex;flex-direction:column;gap:6px;border-top:3px solid #1A2535;padding-top:14px">
<span class="rp-label">Monthly report · ${M}</span>
<h1 style="margin:0;font-family:'Space Grotesk',Arial,sans-serif;font-size:40px;line-height:1.05">${esc(farm.name)}</h1>
<span style="font-size:14px;color:#4A5568">${[loc, `Season ${esc(data.season)}`, 'Prepared by CFM'].filter(Boolean).join(' · ')}</span>
</div>
${changesTable(data.changes, month)}
<div style="display:flex;flex-direction:column;gap:10px"><h2 class="rp-h2" style="font-size:18px">Manager’s summary</h2>${para(c.summary?.text) || '<p class="rp-note">No summary written yet.</p>'}</div>`,
    cover ? `<img src="${esc(cover.url)}" alt="${esc(cover.caption || 'Cover photo')}" style="width:100%;height:680px;object-fit:cover;border-radius:6px">` : `<div style="height:680px;border-radius:6px;background:#E3E8E1"></div>`), true);

  // 2 · Season, weather & water
  const w = data.weather;
  const pct = (a, b) => a != null && b ? `${Math.round((a - b) / b * 100) > 0 ? '+' : ''}${Math.round((a - b) / b * 100)}%` : '–';
  const left2 = `<h2 class="rp-h2">Season &amp; rainfall</h2>${para(c.season?.text)}
<table class="rp-t"><thead><tr><th scope="col" style="width:28%">Rainfall (mm)</th><th scope="col" class="r" style="width:18%">This year</th><th scope="col" class="r" style="width:18%">Long-term avg</th><th scope="col" class="r" style="width:18%">Last year</th><th scope="col" class="r" style="width:18%">vs average</th></tr></thead>
<tbody><tr><th scope="row">${monthShort(month)}</th><td class="r">${n0(w.month.rain)}</td><td class="r">${n0(w.month.lta)}</td><td class="r">${n0(w.month.last)}</td><td class="r">${pct(w.month.rain, w.month.lta)}</td></tr>
<tr><th scope="row">Season to date (from 1 Jul)</th><td class="r">${n0(w.season.rain)}</td><td class="r">${n0(w.season.lta)}</td><td class="r">${n0(w.season.last)}</td><td class="r">${pct(w.season.rain, w.season.lta)}</td></tr></tbody></table>
<figure style="margin:0;display:flex;flex-direction:column;gap:6px">${rainChart(w.chart)}<div class="rp-legend" style="margin-top:0"><span><span style="width:10px;height:10px;background:#1A2535"></span>Month, this year</span><span><span style="width:10px;height:10px;background:#B8C9BE"></span>Month, average</span><span><span style="width:16px;height:2px;background:#2F6B4F"></span>Season to date</span><span><span style="width:16px;border-top:2px dashed #6B7686"></span>Average to date</span></div></figure>
${w.hasObs ? `<h2 class="rp-h2 gap">Weather</h2><div class="rp-tiles">${tile('Rain days', n0(w.rainDays))}${tile('Avg max', w.tmax != null ? `${n1(w.tmax)}°C` : '–', w.tmaxLta != null ? `${signed(w.tmax - w.tmaxLta, n1)}° on average` : '')}${tile('Avg min', w.tmin != null ? `${n1(w.tmin)}°C` : '–', w.tminLta != null ? `${signed(w.tmin - w.tminLta, n1)}° on average` : '')}${tile('Days over 38°C', n0(w.hotDays))}</div>` : ''}`;
  const o = c.outlook || {};
  // BOM's own words, saved with the report when the outlook section was opened
  const ob = o.bom || {};
  const bomItems = [...(ob.lines || []), ...(ob.overview || []).filter(t => !(ob.lines || []).some(l => l.includes(t) || t.includes(l)))].slice(0, 2);
  const bomBlock = on(c, 'outlook') && o.showBom !== false && bomItems.length ? `<div class="rp-bom"><span class="rp-label">From the Bureau of Meteorology</span><ul>${bomItems.map(t => `<li>${esc(t)}</li>`).join('')}</ul><span class="rp-sub">${esc(ob.title || 'Long-range forecast')}${ob.issued ? `, issued ${esc(ob.issued)}` : ''}.</span></div>` : '';
  const isEc = /ecmwf/i.test(o.source || '') || (o.tmean !== undefined && o.tmean !== '' && o.tmean !== null && !/bom|bureau/i.test(o.source || ''));
  const vs = isEc ? 'above average' : 'above median';
  const obar = (label, p, note) => p === '' || p == null ? '' : `<div class="rp-obar"><div class="row"><span>${label}</span><b>${Math.round(p)}% chance ${vs}</b></div><div class="bar"><div style="width:${Math.max(0, Math.min(100, p))}%"></div></div>${note ? `<span class="rp-sub">${esc(note)}</span>` : ''}</div>`;
  const src = isEc ? `Source: ECMWF SEAS5 seasonal forecast for the farm's location (51 model runs) via Open-Meteo, CC BY 4.0${o.issued ? `; ${esc(String(o.issued).replace(/^ECMWF,\s*/i, 'retrieved '))}` : ''}.`
    : `Source: Bureau of Meteorology long-range forecast${o.issued ? `, issued ${esc(o.issued)}` : ''}.`;
  const outlook = on(c, 'outlook') && (o.rain !== undefined && o.rain !== '') ? `<h2 class="rp-h2">Seasonal outlook${o.period ? ` · ${esc(o.period)}` : ''}</h2>${para(o.text)}${obar('Rainfall', o.rain)}${isEc ? obar('Average temperature', o.tmean) : ''}${obar('Maximum temperature', o.tmax)}${obar('Minimum temperature', o.tmin)}<p class="rp-note">${src}</p>${bomBlock}` : '';
  const wa = data.water;
  const water = on(c, 'water') && wa.has ? `<h2 class="rp-h2${outlook ? ' gap' : ''}">Water</h2>${para(c.water?.text)}<div class="rp-tiles">${tile('Licence', wa.licence ? `${n0(wa.licence)} ML` : '–', `water year ${wa.waterYear}`)}${tile('Used to date', `${n0(wa.used)} ML`, wa.licence ? `${Math.round(wa.used / wa.licence * 100)}% of licence` : '')}${tile('Remaining', wa.licence ? `${n0(wa.licence - wa.used)} ML` : '–')}${tile(`Used in ${monthShort(month)}`, `${n0(wa.usedMonth)} ML`)}</div>
${wa.bores.length ? `<table class="rp-t"><thead><tr><th scope="col" style="width:34%">Bore</th><th scope="col" class="r" style="width:22%">Meter ${fmtDate(monthEndOf(prevMonthOf(month)))}</th><th scope="col" class="r" style="width:22%">Meter ${fmtDate(monthEndOf(month))}</th><th scope="col" class="r" style="width:22%">Used (ML)</th></tr></thead><tbody>${wa.bores.map(b => `<tr><th scope="row">${esc(b.name)}</th><td class="r">${n0(b.start)}</td><td class="r">${n0(b.end)}</td><td class="r">${n0(b.used)}</td></tr>`).join('')}</tbody><tfoot><tr><th scope="row">${monthShort(month)}</th><td><br></td><td><br></td><td class="r">${n0(wa.bores.reduce((t, b) => t + b.used, 0))}</td></tr></tfoot></table>` : ''}` : '';
  if (on(c, 'season') || outlook || water) page(cols(on(c, 'season') ? left2 : '', outlook + water));

  // 3 · Cropping
  const crops = data.crops;
  const picks = c.cropping?.fieldNotes || [];
  const notes = data.fieldNotes.filter(n => picks.includes(n.id)).slice(0, 3);
  const agroPicks = c.cropping?.agronomist || [];
  const agro = data.agronomist.filter(a => agroPicks.includes(a.id));
  const cropTbl = crops.length ? `<table class="rp-t"><thead><tr><th scope="col" style="width:22%">Season ${esc(data.season)}</th><th scope="col" class="r" style="width:13%">Budget ha</th><th scope="col" class="r" style="width:13%">Forecast ha</th><th scope="col" class="r" style="width:13%">Budget yield</th><th scope="col" class="r" style="width:13%">Reforecast</th><th scope="col" class="r" style="width:13%">Budget prod</th><th scope="col" class="r" style="width:13%">Est. prod</th></tr></thead>
<tbody>${crops.slice(0, 8).map(r => `<tr><th scope="row">${esc(r.crop)}</th><td class="r">${n0(r.budgetHa)}</td><td class="r">${n0(r.forecastHa)}${r.plantedHa && !r.permanent ? `<div class="rp-sub">${n0(r.plantedHa)} planted</div>` : r.permanent ? '<div class="rp-sub">permanent</div>' : ''}</td><td class="r">${r.budgetYield != null ? `${n1(r.budgetYield)} ${r.unit}/ha` : '–'}</td><td class="r"${r.reforecastChanged ? ' style="font-weight:700"' : ''}>${r.reYield != null ? `${n1(r.reYield)} ${r.unit}/ha${r.reforecastChanged ? (r.reYield < r.budgetYield ? ' ▼' : ' ▲') : ''}` : '–'}</td><td class="r">${r.budgetProd != null ? `${n0(r.budgetProd)} ${r.unit}` : '–'}</td><td class="r"${r.reforecastChanged ? ' style="font-weight:700"' : ''}>${r.estProd != null ? `${n0(r.estProd)} ${r.unit}` : '–'}</td></tr>`).join('')}</tbody></table>` : '<p class="rp-note">No crops in this season’s crop plan.</p>';
  const cropNote = crops.length ? '<p class="rp-note">Forecast ha is planted area where planted, otherwise the current crop plan, less area taken out. Budget is as approved; changes to the plan show as the difference.</p>' : '';
  const notesBlock = notes.length ? `<div style="display:flex;flex-direction:column;gap:8px"><span class="rp-label">From the field</span><div style="display:flex;flex-direction:column;gap:10px">${notes.map(n => `<div class="rp-quote"><span>“${esc(n.text)}”</span><span>${esc(n.who)}, ${esc(n.where)}${n.crop ? ' ' + esc(n.crop.toLowerCase()) : ''}, ${fmtDate(n.date)}</span></div>`).join('')}</div></div>` : '';
  const agroBlock = agro.length || c.cropping?.agronomistSummary ? `<div class="rp-agro"><span class="rp-label">From the agronomist</span>${c.cropping?.agronomistSummary ? para(c.cropping.agronomistSummary).replace(/rp-p/g, 't') : agro.map(a => `<span class="t">${esc(a.text)}</span>`).join('')}${agro.length ? `<span class="w">${esc([...new Set(agro.map(a => a.who))].join('; '))}, visits on ${agro.map(a => fmtDate(a.date)).join(' and ')}</span>` : ''}</div>` : '';
  const y = c.yield || {};
  const yieldBlock = on(c, 'yield') && y.image ? `<h2 class="rp-h2 gap">Yield zones</h2>${para(y.text)}<figure style="margin:0;display:flex;flex-direction:column;gap:6px">${y.caption ? `<figcaption class="rp-note">${esc(y.caption)}</figcaption>` : ''}<img src="${esc(y.image)}" alt="${esc(y.caption || 'Yield zone map')}" style="width:100%;max-height:300px;object-fit:contain;border-radius:4px"></figure>` : '';
  if (on(c, 'cropping')) page(cols(`<h2 class="rp-h2">Cropping</h2>${para(c.cropping?.text)}${cropTbl}${cropNote}${notesBlock}`, agroBlock + yieldBlock));

  // 4 · Inputs, livestock & WHS
  const inp = data.inputs;
  const totals = inp.reduce((t, i) => ({ u: t.u + i.usedV, o: t.o + i.onHandV }), { u: 0, o: 0 });
  const inputsBlock = on(c, 'inputs') && inp.length ? `<h2 class="rp-h2">Inputs: used and on hand</h2>${para(c.inputs?.text)}
<div class="rp-tiles" style="grid-template-columns:repeat(2,minmax(0,1fr))">${tile('What have we used?', money(totals.u), 'season to date, at average cost', 'dark')}${tile('What do we have?', money(totals.o), `on hand at ${fmtDate(monthEndOf(month))}`, 'green')}</div>
<table class="rp-t"><thead><tr><th scope="col" style="width:30%">Input</th><th scope="col" class="r" style="width:35%">Used to date</th><th scope="col" class="r" style="width:35%">On hand</th></tr></thead>
<tbody>${inp.map(i => `<tr><th scope="row">${i.label}</th><td class="r">${money(i.usedV)}${i.used != null ? `<div class="rp-sub">${n0(i.used)} ${esc(i.unit)}</div>` : ''}</td><td class="r">${money(i.onHandV)}${i.onHand != null ? `<div class="rp-sub">${n0(i.onHand)} ${esc(i.unit)}</div>` : ''}</td></tr>`).join('')}</tbody>
<tfoot><tr><th scope="row">Total</th><td class="r">${money(totals.u)}</td><td class="r">${money(totals.o)}</td></tr></tfoot></table>
${data.liveSales && (data.liveSales.ytd.head || data.liveSales.bud.head) ? '' : '<p class="rp-note">From the stocktake ledger, valued at average cost. Still to use and still to buy follow once input plans are in the system.</p>'}` : '';
  const L = data.livestock;
  // Cattle sales vs budget — $/hd rather than $/kg, as sale weights are dressed and the budget is liveweight
  const LS = data.liveSales && (data.liveSales.ytd.head || data.liveSales.bud.head) ? data.liveSales : null;
  const vr = (a, b, f) => { if (!b) return '–'; const v = a - b; return `<span style="color:${v >= 0 ? '#2F6B4F' : '#B4432F'}">${v >= 0 ? '+' : '−'}${f(Math.abs(v))}</span>`; };
  const liveSalesBlock = LS ? (() => {
    const hd = o => o.head ? o.dollars / o.head : null;
    const kg = o => o.kgHead ? o.kg / o.kgHead : null;
    const bKg = LS.bud.head ? LS.bud.kg / LS.bud.head : null;
    const r = (label, m, y, b, f, varAB) => `<tr><th scope="row">${label}</th><td class="r">${m != null && m !== 0 ? f(m) : '–'}</td><td class="r">${y != null && y !== 0 ? f(y) : '–'}</td><td class="r">${b != null && b !== 0 ? f(b) : '–'}</td><td class="r">${varAB ? vr(y || 0, b, f) : '–'}</td></tr>`;
    return `<table class="rp-t" style="margin-top:10px"><thead><tr><th scope="col" style="width:28%">Cattle sales</th><th scope="col" class="r">${monthShort(month)}</th><th scope="col" class="r">Season to date</th><th scope="col" class="r">Budget to date</th><th scope="col" class="r">Variance</th></tr></thead>
<tbody>${r('Head sold', LS.month.head, LS.ytd.head, LS.bud.head, n0, true)}${r('$/hd', hd(LS.month), hd(LS.ytd), LS.bud.head ? LS.bud.dollars / LS.bud.head : null, money, true)}</tbody>
<tfoot><tr><th scope="row">Gross sales</th><td class="r">${money(LS.month.dollars)}</td><td class="r">${money(LS.ytd.dollars)}</td><td class="r">${money(LS.bud.dollars)}</td><td class="r">${vr(LS.ytd.dollars, LS.bud.dollars, money)}</td></tr></tfoot></table>`;
  })() : '';
  const lcPicks = c.livestock?.comments || [];
  const lcs = (data.liveComments || []).filter(x => lcPicks.includes(x.id)).slice(0, 3);
  const liveQuotes = lcs.length ? `<div style="display:flex;flex-direction:column;gap:8px;margin-top:10px">${lcs.map(x => `<div class="rp-quote"><span>“${esc(x.text)}”</span><span>${esc(x.who)}, ${fmtDate(x.date)}</span></div>`).join('')}</div>` : '';
  const liveBlock = on(c, 'livestock') && L ? `<h2 class="rp-h2">Livestock</h2>${para(c.livestock?.text)}
<table class="rp-t"><thead><tr><th scope="col" style="width:22%">Head, ${monthShort(month)}</th><th scope="col" class="r">Opening</th><th scope="col" class="r">Births</th><th scope="col" class="r">Purchases</th><th scope="col" class="r">Sales</th><th scope="col" class="r">Deaths</th>${L.hasTransfers ? '<th scope="col" class="r">Transfers</th>' : ''}<th scope="col" class="r">Closing</th></tr></thead>
<tbody>${L.rows.map(r => `<tr><th scope="row">${esc(r.cls)}</th>${['opening', 'births', 'purchases', 'sales', 'deaths', ...(L.hasTransfers ? ['transfers'] : []), 'closing'].map(k => `<td class="r">${r[k] ? n0(r[k]) : (k === 'opening' || k === 'closing' ? '0' : '–')}</td>`).join('')}</tr>`).join('')}</tbody>
<tfoot><tr><th scope="row">Total</th>${['opening', 'births', 'purchases', 'sales', 'deaths', ...(L.hasTransfers ? ['transfers'] : []), 'closing'].map(k => `<td class="r">${n0(L.total[k])}</td>`).join('')}</tr></tfoot></table>${liveSalesBlock}${liveQuotes}` : (on(c, 'livestock') && LS ? `<h2 class="rp-h2">Livestock</h2>${para(c.livestock?.text)}${liveSalesBlock}${liveQuotes}` : '');
  const W = c.whs || {};
  // With cattle sales the livestock column is long, so WHS moves under Inputs
  const whsLeft = !!(LS && liveBlock && inputsBlock);
  const whsBlock = on(c, 'whs') && (W.text || W.lti !== undefined) ? `<h2 class="rp-h2${(whsLeft ? inputsBlock : liveBlock) ? ' gap' : ''}">Work health &amp; safety</h2><div class="rp-tiles">${tile('Lost-time injuries', W.lti ?? '–')}${tile('Near misses', W.near ?? '–')}${tile('Inductions', W.inductions ?? '–')}${tile('Training sessions', W.training ?? '–')}</div>${para(W.text)}` : '';
  if (inputsBlock || liveBlock || whsBlock) page(whsLeft ? cols(inputsBlock + whsBlock, liveBlock) : cols(inputsBlock, liveBlock + whsBlock));

  // 5 · Marketing
  const mk = data.marketing;
  if (on(c, 'marketing') && (mk.rows.length || mk.charts.length)) {
    const pr = (v, u) => v != null ? `$${n0(v)}/${esc(u)}` : '–';
    const vb = (a, b) => { if (a == null || !b) return '–'; const d = a - b, pc = Math.round(d / b * 100); return `<span style="color:${d >= 0 ? '#2F6B4F' : '#B4432F'};font-weight:600">${d >= 0 ? '+' : '−'}$${n0(Math.abs(d))} (${d >= 0 ? '+' : '−'}${Math.abs(pc)}%)</span>`; };
    const tbl = `<table class="rp-t"><thead><tr><th scope="col" style="width:14%">Commodity</th><th scope="col" class="r" style="width:10%">Est. production</th><th scope="col" class="r" style="width:10%">Contracted</th><th scope="col" class="r" style="width:8%">% contracted</th><th scope="col" class="r" style="width:10%">Uncontracted</th><th scope="col" class="r" style="width:10%">Avg contract</th><th scope="col" class="r" style="width:10%">Budget price</th><th scope="col" class="r" style="width:12%">Market now</th><th scope="col" class="r" style="width:16%">Market vs budget</th></tr></thead>
<tbody>${mk.rows.map(r => `<tr><th scope="row">${esc(r.commodity)}</th><td class="r">${r.est != null ? `${n0(r.est)} ${esc(r.unit)}` : '–'}</td><td class="r">${n0(r.contracted)} ${esc(r.unit)}</td><td class="r">${r.pct != null ? Math.round(r.pct * 100) + '%' : '–'}</td><td class="r">${r.uncontracted != null ? `${n0(r.uncontracted)} ${esc(r.unit)}` : '–'}</td><td class="r">${pr(r.avg, r.unit)}</td><td class="r">${pr(r.budget, r.unit)}</td><td class="r">${pr(r.market, r.unit)}${r.marketDate ? `<div class="rp-sub">${fmtDate(r.marketDate)}</div>` : ''}</td><td class="r">${vb(r.market, r.budget)}</td></tr>`).join('')}</tbody></table>`;
    const tblOut = mk.rows.length ? tbl : '';
    const charts = mk.charts.filter(ch => ch.series.length || ch.contracts.length);
    const chartsHtml = charts.length ? `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:36px">${charts.map(ch => `<figure style="margin:0;display:flex;flex-direction:column;gap:4px"><figcaption style="font-size:13px;font-weight:600">${esc(ch.commodity)}: daily price ($/${esc(ch.unit)}), last 6 months, with our contracts${ch.budget ? ' and budget' : ''}</figcaption>${priceChart(ch)}</figure>`).join('')}</div>
<div class="rp-legend"><span><span style="width:16px;height:2px;background:#1A2535"></span>Daily market price</span>${charts.some(ch => ch.series.some(p => p.fb)) ? `<span><span style="width:16px;border-top:2px dashed #8A94A6"></span>Earlier crop year's price</span>` : ''}${(() => { const yrs = [...new Set(charts.flatMap(ch => ch.contracts.map(c => c.cy || ch.season)))].sort();
  const season = charts[0]?.season;
  return (yrs.length ? yrs : [season]).map(y => { const col = cyColor(y, season); return `<span><span style="width:10px;height:10px;border-radius:50%;background:${col.fill};border:1px solid ${col.stroke}"></span>${esc(y || '')} contracts</span>`; }).join(''); })()}<span><span style="width:16px;border-top:2px dashed #2F6B4F"></span>Our average contract price</span><span><span style="width:16px;border-top:2px dotted #7A3E9D"></span>Budget price</span></div>` : '';
    page(`<h2 class="rp-h2">Marketing</h2>${c.marketing?.text ? `<div style="max-width:900px">${para(c.marketing.text)}</div>` : ''}${tblOut}${chartsHtml}<p class="rp-note">Contracts from the Outputs module; budget prices from the Management Report; daily prices from the system’s price feeds${charts.some(ch => ch.region) ? ` (${esc([...new Set(charts.map(ch => ch.region).filter(Boolean))].join(', '))})` : ''}; production estimates from the cropping reforecast. Market now is the latest daily price up to ${fmtDate(monthEndOf(month))}.${charts.filter(ch => ch.fallbackYears?.length).map(ch => ` ${esc(ch.commodity)} prices before ${fmtDate(ch.seasonFrom)} are for the ${esc(ch.fallbackYears.join(' / '))} crop, as the ${esc(ch.cropYear)} crop wasn't quoted yet.`).join('')}</p>`);
  }

  // 6 · Other updates & photos
  const photos = (c.photos?.items || []).filter(p => p.url);
  const other = on(c, 'other') && (c.other?.text || c.other?.next) ? `<h2 class="rp-h2">Other updates</h2>${para(c.other?.text)}${c.other?.next ? `<h2 class="rp-h2 gap">Coming up next month</h2>${para(c.other.next)}` : ''}` : '';
  const ph = photos.slice(0, 4);
  const photoH = ph.length <= 2 ? 250 : 150;
  const photoBlock = ph.length ? `<h2 class="rp-h2">Photos</h2><div style="display:grid;grid-template-columns:${ph.length <= 2 ? '1fr' : 'repeat(2,minmax(0,1fr))'};gap:14px">${ph.map(p => `<div class="rp-photo"><img src="${esc(p.url)}" alt="${esc(p.caption || 'Photo')}" style="height:${photoH}px">${p.caption ? `<span>${esc(p.caption)}</span>` : ''}</div>`).join('')}</div>` : '';
  if (other || photoBlock) page(cols(other, photoBlock));

  // 7 · Management report snapshot (last page)
  const sn = data.snapshot;
  if (on(c, 'snapshot') && c.snapshot?.summary === true && sn?.rows?.length) {   // summary page: off unless ticked
    const vr = (a, b) => { if (a == null || !b) return '–'; const d = a - b; if (Math.abs(d) < 500) return '<span style="color:#4A5568">On budget</span>'; return `<span style="color:${d >= 0 ? '#2F6B4F' : '#B4432F'};font-weight:600">${d >= 0 ? '+' : '−'}${money(Math.abs(d))} (${d >= 0 ? '+' : '−'}${Math.abs(Math.round(d / b * 100))}%)</span>`; };
    const pc = (a, b) => b ? `${Math.round(a / b * 100)}%` : '–';
    const T = sn.total;
    const tbl = `<table class="rp-t"><thead><tr><th scope="col" style="width:26%">Farming income · ${esc(data.season)}</th><th scope="col" class="r" style="width:14%">Budget</th><th scope="col" class="r" style="width:14%">Forecast</th><th scope="col" class="r" style="width:18%">Forecast vs budget</th><th scope="col" class="r" style="width:14%">Invoiced to ${monthShort(month)}</th><th scope="col" class="r" style="width:14%">% of forecast</th></tr></thead>
<tbody>${sn.rows.map(r => `<tr><th scope="row">${esc(r.name)}${r.live ? '<div class="rp-sub">forecast = budget</div>' : r.forecast == null ? '<div class="rp-sub">not in crop plan</div>' : ''}</th><td class="r">${money(r.budget)}</td><td class="r">${r.forecast != null ? money(r.forecast) : r.live ? money(r.budget) : '–'}</td><td class="r">${r.forecast != null ? vr(r.forecast, r.budget) : '–'}</td><td class="r">${money(r.invoiced)}</td><td class="r">${pc(r.invoiced, r.forecast ?? r.budget)}</td></tr>`).join('')}</tbody>
<tfoot><tr><th scope="row">Total</th><td class="r">${money(T.budget)}</td><td class="r">${money(T.forecast)}</td><td class="r">${vr(T.forecast, T.budget)}</td><td class="r">${money(T.invoiced)}</td><td class="r">${pc(T.invoiced, T.forecast)}</td></tr></tfoot></table>`;
    page(`<h2 class="rp-h2">Management report snapshot</h2>${para(c.snapshot?.text)}
<div class="rp-tiles" style="grid-template-columns:repeat(3,minmax(0,1fr));margin-bottom:6px">${tile('Budget', money(T.budget), 'farming income, as approved', 'dark')}${tile('Forecast', money(T.forecast), `${T.forecast >= T.budget ? '+' : '−'}${money(Math.abs(T.forecast - T.budget))} vs budget`, 'green')}${tile('Invoiced to date', money(T.invoiced), `${pc(T.invoiced, T.forecast)} of forecast`)}</div>
${tbl}<p class="rp-note">Budget from the Management Report. Forecast is the crop plan (planted area where planted, otherwise plan, less area taken out) × reforecast or budget yield, priced at contracts for contracted volume and the 30-day average market price for the rest (budget price where there's no market price); livestock carries its budget. Invoiced is sales invoices for ${esc(data.season)} dated to ${fmtDate(monthEndOf(month))}.</p>`);
  }

  // 7b · Management report detail: one economics table per commodity, six to a page
  if (on(c, 'snapshot') && sn?.rows?.length) {
    const M = monthShort(month);
    const sg = (v, f) => v == null || isNaN(v) ? '–' : Math.abs(v) < 0.5 ? '–' : `<span style="color:${v >= 0 ? '#2F6B4F' : '#B4432F'};font-weight:600">${v >= 0 ? '+' : '−'}${f(Math.abs(v))}</span>`;
    const dol = v => v == null || isNaN(v) ? '–' : '$' + n0(v);
    const row = (label, cells, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><th scope="row">${label}</th>${cells.map(x => `<td class="r">${x}</td>`).join('')}</tr>`;
    const card = r => {
      const D2 = r.detail;
      if (r.live) {
        const y = D2.budgetYear, t = D2.budgetTo, a = D2.actual;
        const hd = o => o && o.head ? o.dollars / o.head : null;
        return `<div class="rp-econ"><div class="rp-econ-h"><b>${esc(r.name)}</b><span>Sales · budget is head × kg × $/kg by class</span></div>
<table class="rp-t tight"><thead><tr><th scope="col" style="width:28%"></th><th scope="col" class="r">Budget (year)</th><th scope="col" class="r">Budget to ${M}</th><th scope="col" class="r">Actual to ${M}</th><th scope="col" class="r">Variance</th></tr></thead><tbody>
${row('Head sold', [n0(y.head), t ? n0(t.head) : '–', n0(a.head), t ? sg(a.head - t.head, n0) : '–'])}
${row('$/hd', [dol(hd(y)), t ? dol(hd(t)) : '–', dol(hd(a)), t && hd(t) && hd(a) ? sg(hd(a) - hd(t), n0).replace(/([+−])/, '$1$') : '–'])}
${row('Gross income', [money(y.dollars), t ? money(t.dollars) : '–', money(a.dollars), t ? sg(a.dollars - t.dollars, money) : '–'], 'rp-econ-tot')}
</tbody></table></div>`;
      }
      const B = D2.budget, F = D2.forecast, A = D2.actual, u = esc(r.unit);
      return `<div class="rp-econ"><div class="rp-econ-h"><b>${esc(r.name)}</b><span>Forecast = crop plan × contracts / 30-day market price</span></div>
<table class="rp-t tight"><thead><tr><th scope="col" style="width:28%"></th><th scope="col" class="r">Budget</th><th scope="col" class="r">Forecast</th><th scope="col" class="r">Actual to ${M}</th><th scope="col" class="r">Forecast vs budget</th></tr></thead><tbody>
${row('Area (ha)', [n0(B.area), F ? n0(F.area) : '–', A.area != null ? n0(A.area) + '<div class="rp-sub">planted</div>' : '–', F ? sg(F.area - B.area, v => n0(v) + ' ha') : '–'])}
${row(`Production (${u})`, [n0(B.prod), F ? n0(F.prod) : '–', A.sold != null ? n0(A.sold) + '<div class="rp-sub">sold</div>' : '–', F ? sg(F.prod - B.prod, v => n0(v) + ' ' + u) : '–'])}
${row(`Yield (${u}/ha)`, [B.yld != null ? n1(B.yld) : '–', F && F.yld != null ? n1(F.yld) : '–', '–', F && F.yld != null && B.yld != null ? sg(F.yld - B.yld, n1) : '–'])}
${row(`Price ($/${u})`, [dol(D2.price), F && D2.fcPrice ? dol(D2.fcPrice.price) + `<div class="rp-sub">${D2.fcPrice.contracted && D2.fcPrice.open ? 'contracts + ' + (D2.fcPrice.avg30 != null ? '30-day avg' : 'budget') : D2.fcPrice.contracted ? 'contracts' : D2.fcPrice.avg30 != null ? '30-day avg' : 'budget'}</div>` : '–', A.price != null ? dol(A.price) + '<div class="rp-sub">realised</div>' : '–', F && D2.fcPrice && D2.price ? sg(D2.fcPrice.price - D2.price, v => '$' + n0(v)) : '–'])}
${row('Gross income', [money(r.budget), r.forecast != null ? money(r.forecast) : '–', money(r.invoiced), r.forecast != null ? sg(r.forecast - r.budget, money) : '–'], 'rp-econ-tot')}
</tbody></table></div>`;
    };
    for (let i = 0; i < sn.rows.length; i += 6) {
      const chunk = sn.rows.slice(i, i + 6);
      page(`<h2 class="rp-h2">Management report · by commodity${sn.rows.length > 6 ? ` (${Math.floor(i / 6) + 1} of ${Math.ceil(sn.rows.length / 6)})` : ''}</h2>
${i === 0 && c.snapshot?.summary !== true ? para(c.snapshot?.text) : ''}<div class="rp-econ-grid">${chunk.map(card).join('')}</div>`);
    }
  }

  const total = pages.length;
  return pages.map((p, i) => `<section class="rp-page" data-page="${i + 1}">${p.cover ? '' : head}${p.body}<div class="rp-foot"><span>${esc(farm.name)} · Monthly report · ${M}</span><span>Page ${i + 1} of ${total}</span></div></section>`);
}
function monthEndOf(m) { const [y, mm] = m.split('-').map(Number); return `${y}-${String(mm).padStart(2, '0')}-${String(new Date(Date.UTC(y, mm, 0)).getUTCDate()).padStart(2, '0')}`; }

// Full standalone document for printing to PDF
export function printDocument(pagesHtml, title) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap">
<style>@page{size:A4 landscape;margin:0}html,body{margin:0;padding:0;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
${PAGE_CSS}
.rp-page{width:297mm;height:210mm;page-break-after:always;break-after:page}
.rp-page:last-child{page-break-after:auto;break-after:auto}</style></head><body>${pagesHtml.join('')}</body></html>`;
}
