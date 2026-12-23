/**
 * Draw the README charts from bench/results.json, one light and one dark file each.
 *
 *   node bench/charts.mjs
 *
 * Bars start at zero and carry their value; the package is blue, everything else grey.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const data = JSON.parse(readFileSync(new URL('bench/results.json', root), 'utf8'));
const out = new URL('docs/assets/', root);
mkdirSync(out, { recursive: true });

const THEMES = {
  light: { surface: '#ffffff', edge: '#e4e4e4', text: '#191919', soft: '#666666', own: '#257de0', other: '#b4b4b4', grid: '#ececec' },
  dark: { surface: '#191919', edge: '#333333', text: '#efefef', soft: '#9c9c9c', own: '#338ced', other: '#6b6b6b', grid: '#2b2b2b' },
};
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;
const WIDTH = 860;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** Square at the baseline, rounded at the data end. */
function bar(x, y, w, h, fill) {
  const r = Math.min(4, w);
  return `<path d="M${x} ${y}h${w - r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${r - w}z" fill="${fill}"/>`;
}

function bars({ title, subtitle, note, rows, format, tick, ticks }, c) {
  const left = 232;
  const right = 90;
  const top = 92;
  const slot = 32;
  const thick = 16;
  const plot = WIDTH - left - right;
  const max = ticks.at(-1);
  const bottom = top + rows.length * slot;
  const height = bottom + 34 + note.length * 17 + 14;
  const x = (v) => left + (v / max) * plot;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${esc(`${title}. ${rows.map((r) => `${r.label}: ${format(r.value)}`).join('; ')}`).replace(/"/g, '&quot;')}" font-family="${FONT}">`,
    `<rect x=".5" y=".5" width="${WIDTH - 1}" height="${height - 1}" rx="12" fill="${c.surface}" stroke="${c.edge}"/>`,
    `<text x="28" y="38" font-size="18" font-weight="600" fill="${c.text}">${esc(title)}</text>`,
    `<text x="28" y="61" font-size="13" fill="${c.soft}">${esc(subtitle)}</text>`,
  ];
  for (const t of ticks) {
    parts.push(
      `<path d="M${x(t)} ${top - 6}V${bottom}" stroke="${c.grid}"/>`,
      `<text x="${x(t)}" y="${bottom + 18}" font-size="11" text-anchor="middle" fill="${c.soft}">${esc(tick(t))}</text>`,
    );
  }
  rows.forEach((row, i) => {
    const y = top + i * slot + (slot - thick) / 2;
    const base = y + thick / 2 + 4.5;
    const w = Math.max(2, (row.value / max) * plot);
    parts.push(
      `<text x="${left - 14}" y="${base}" font-size="13" text-anchor="end" fill="${c.text}"${row.own ? ' font-weight="600"' : ''}>${esc(row.label)}</text>`,
      bar(left, y, w, thick, row.own ? c.own : c.other),
      `<text x="${left + w + 8}" y="${base}" font-size="13" fill="${c.text}"${row.own ? ' font-weight="600"' : ''}>${esc(format(row.value))}</text>`,
    );
  });
  note.forEach((line, i) => parts.push(`<text x="28" y="${bottom + 48 + i * 17}" font-size="11.5" fill="${c.soft}">${esc(line)}</text>`));
  parts.push('</svg>');
  return parts.join('\n');
}

for (const chart of data.charts) {
  const format = (v) => (chart.unit === 's' ? `${v.toFixed(1)} s` : Math.round(v).toLocaleString('en-US'));
  const tick = (v) => (chart.unit === 's' ? `${v} s` : format(v));
  const rows = [...chart.rows].sort((a, b) => a.value - b.value);
  for (const [mode, colours] of Object.entries(THEMES)) {
    writeFileSync(new URL(`${chart.id}-${mode}.svg`, out), `${bars({ ...chart, rows, format, tick }, colours)}\n`);
  }
}
/** The title picture: one program, ticked off step by step, and the answer it returns. */
function hero(c) {
  const mono = `ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace`;
  const steps = [
    ['goto', '/account'],
    ['click', 'Show recovery code'],
    ['read', '/recovery code is ([A-Z]{6})/  as code'],
    ['click', 'Close'],
    ['type', 'Confirmation code  {{code}}'],
    ['click', 'Confirm'],
    ['read', '/Code (accepted|rejected)/  as result'],
  ];
  const top = 146;
  const row = 27;
  const end = steps.length * 0.45 + 0.6;
  const height = top + steps.length * row + 34;
  const line = steps
    .map(([verb, rest], i) => {
      const y = top + i * row;
      const at = `style="animation-delay:${(0.5 + i * 0.45).toFixed(2)}s"`;
      return [
        `<circle cx="50" cy="${y - 4.5}" r="7.5" fill="none" stroke="${c.edge}" stroke-width="1.5"/>`,
        `<g class="on" ${at}><circle cx="50" cy="${y - 4.5}" r="8" fill="${c.own}"/><path d="M46.4 ${y - 4.3}l2.6 2.6 4.8-5" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></g>`,
        `<text x="72" y="${y}" font-size="13.5"><tspan fill="${c.text}" font-weight="600">${verb}</tspan><tspan x="122" fill="${c.soft}">${esc(rest)}</tspan></text>`,
      ].join('');
    })
    .join('\n');
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="faster-browser-agent: one browser_act call runs seven steps and returns two values" font-family="${FONT}">`,
    `<style>.on{animation:on .3s ease-out both}@keyframes on{from{opacity:0}to{opacity:1}}@media (prefers-reduced-motion:reduce){.on{animation:none}}</style>`,
    `<rect x=".5" y=".5" width="${WIDTH - 1}" height="${height - 1}" rx="12" fill="${c.surface}" stroke="${c.edge}"/>`,
    `<text x="34" y="52" font-size="27" font-weight="700" letter-spacing="-.5" fill="${c.text}">faster-browser-agent</text>`,
    `<text x="34" y="78" font-size="14.5" fill="${c.soft}">One call runs the whole program. The model gets the answer, not the page.</text>`,
    `<text x="34" y="114" font-size="12" fill="${c.soft}">browser_act, 7 steps</text>`,
    `<path d="M520 98V${height - 28}" stroke="${c.grid}"/>`,
    `<g font-family="${mono}">${line}</g>`,
    `<text x="552" y="114" font-size="12" fill="${c.soft}">what the model reads</text>`,
    `<g class="on" style="animation-delay:${end.toFixed(2)}s"><g font-family="${mono}" font-size="15" fill="${c.text}"><text x="552" y="${top}">code = "AWKJIL"</text><text x="552" y="${top + row}">result = "accepted"</text></g>`,
    `<text x="552" y="${top + row * 4 + 6}" font-size="34" font-weight="700" letter-spacing="-.8" fill="${c.text}">${data.hero.seconds} s</text>`,
    `<text x="552" y="${top + row * 5 + 2}" font-size="13" fill="${c.soft}">for all seven steps in the browser,</text><text x="552" y="${top + row * 5 + 20}" font-size="13" fill="${c.soft}">measured, page load included</text></g>`,
    '</svg>',
  ].join('\n');
}
for (const [mode, colours] of Object.entries(THEMES)) writeFileSync(new URL(`hero-${mode}.svg`, out), `${hero(colours)}\n`);

console.log(`the title picture and ${data.charts.length} charts written to docs/assets`);
