// netlify/functions/bom-outlook.js
// Reads the Bureau of Meteorology's public long-range outlook page (text version) and returns
// the issue date, forecast period, the national overview and any sentences naming each state.
// Used by the Monthly Report builder to pre-fill the seasonal outlook. The farm's own
// "% chance above median" figures still come from the BOM map (point data is a paid BOM product).
// GET /.netlify/functions/bom-outlook

const PAGE = 'https://www.bom.gov.au/climate/ahead/outlooks/';
const STATES = ['Northern Territory', 'Queensland', 'New South Wales', 'Victoria', 'Tasmania',
  'South Australia', 'Western Australia', 'northern Australia', 'south-eastern Australia', 'eastern Australia'];
const MON = { January: 'Jan', February: 'Feb', March: 'Mar', April: 'Apr', May: 'May', June: 'Jun', July: 'Jul',
  August: 'Aug', September: 'Sep', October: 'Oct', November: 'Nov', December: 'Dec' };

const strip = h => h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&ndash;|&#8211;/g, '–')
  .replace(/&mdash;|&#8212;/g, '—').replace(/&rsquo;|&#8217;/g, '’').replace(/\s+/g, ' ').trim();

export default async function handler() {
  try {
    const res = await fetch(PAGE, { headers: { 'User-Agent': 'Mozilla/5.0 (farm reporting tool)', Accept: 'text/html' } });
    if (!res.ok) throw new Error(`BOM returned ${res.status}`);
    const html = await res.text();

    const h1 = strip((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '');
    const issued = (strip(html).match(/Issued\s+(\d{1,2}\s+[A-Z][a-z]+\s+\d{4})/) || [])[1] || null;

    // Overview bullets: the list after the "Long-range forecast overview" heading
    let overview = [];
    const ov = html.split(/Long-range forecast overview/i)[1];
    if (ov) {
      const block = ov.split(/<h2/i)[0];
      overview = [...block.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(m => strip(m[1])).filter(Boolean);
      if (!overview.length) overview = strip(block).split(/(?<=\.)\s+/).filter(s => s.length > 20).slice(0, 5);
    }
    const text = strip(html);
    const lead = overview.join(' ') + ' ' + text;
    const pm = lead.match(/forecast for ([A-Z][a-z]+) to ([A-Z][a-z]+)/);
    const period = pm ? `${MON[pm[1]] || pm[1]} to ${MON[pm[2]] || pm[2]}` : (h1.match(/for (.+)$/) || [])[1] || null;

    // Sentences naming each state / region, taken paragraph by paragraph (and list items)
    // from the summary sections so headings don't run into the text
    const after = html.split(/Long-range forecast overview/i)[1] || html;
    const blocks = [...after.matchAll(/<(p|li)[^>]*>([\s\S]*?)<\/\1>/gi)].map(m => strip(m[2])).filter(Boolean);
    const sentences = blocks.flatMap(b => b.split(/(?<=[.!?])\s+(?=[A-Z])/)).map(s => s.trim())
      .filter(s => s.length > 25 && s.length < 400 && !/shows:$/.test(s));
    const re = st => st === 'eastern Australia' ? /(?<!south-)\beastern Australia/ : new RegExp(st.replace('-', '\\-'));
    const regions = {};
    STATES.forEach(st => {
      const hits = [...new Set(sentences.filter(s => re(st).test(s)))].slice(0, 6);
      if (hits.length) regions[st] = hits;
    });

    return new Response(JSON.stringify({ ok: true, url: PAGE, title: h1, issued, period, overview, regions, fetchedAt: new Date().toISOString() }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=21600' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message, url: PAGE }), { status: 502, headers: { 'Content-Type': 'application/json' } });
  }
}
