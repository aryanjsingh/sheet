// designeer.xyz inspiration index, rebuilt from docs/reference/designeer-reference.png.
// The reference is a retina capture: CSS px = image px × 0.6875. One visual group per op;
// each op is written through the MCP exactly as an agent would.
export const artboard = {
  name: 'designeer — Inspiration',
  styles: { width: '1376px', height: '1000px', display: 'flex', flexDirection: 'row', alignItems: 'stretch', backgroundColor: '#000000', paddingLeft: '95px', paddingRight: '53px' },
};

const SANS = 'font-family:Geist;';
const MONO = "font-family:'Geist Mono';";
const line = (d, size = 16, color = '#BDBDBD', width = 1.6) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  dice: '<rect x="2" y="9" width="12" height="12" rx="2.5"/><path d="M10 9V6.5A2.5 2.5 0 0 1 12.5 4h5A2.5 2.5 0 0 1 20 6.5v5a2.5 2.5 0 0 1-2.5 2.5H14"/><circle cx="6" cy="13" r=".6"/><circle cx="10" cy="17" r=".6"/><circle cx="15.5" cy="8.5" r=".6"/>',
  stack: '<rect x="3" y="3" width="18" height="5" rx="2"/><rect x="3" y="10" width="18" height="4" rx="2"/><rect x="3" y="16" width="18" height="5" rx="2"/>',
  devices: '<path d="M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8"/><path d="M10 19v-4"/><path d="M7 19h5"/><rect x="16" y="12" width="6" height="10" rx="2"/>',
  megaphone: '<path d="m3 11 14-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/><path d="M20 9.5h2M20 13h2M19.5 6l1.5-1.5"/>',
  arrow: '<path d="M7 17 17 7M8 7h9v9"/>',
  bulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/><path d="M19 3l1-1M20.5 6H22"/>',
  components: '<circle cx="12" cy="6" r="3"/><circle cx="18" cy="12" r="3"/><circle cx="12" cy="18" r="3"/><circle cx="6" cy="12" r="3"/>',
  code: '<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>',
  visuals: '<rect x="3" y="4" width="16" height="16" rx="4"/><path d="M3 14l5-5 8 8M11 8l5 5"/><path d="M20 2v4M18 4h4"/>',
  tools: '<path d="m4 4 6.5 6.5"/><path d="m14 14 6 6"/><path d="M20 4 4 20"/><circle cx="4.5" cy="4.5" r="2"/><path d="m17 3 4 4-2 2-4-4z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
};
const key = k => `<div style="${SANS}display:flex;align-items:center;justify-content:center;width:24px;height:23px;flex-shrink:0;border:1px solid #2B2B2B;border-radius:6px;background-color:#161616;font-size:12px;line-height:14px;color:#BDBDBD">${k}</div>`;
const divider = '<div style="width:1px;height:18px;flex-shrink:0;background-color:#2A2A2A"></div>';
const dashed = pad => `<div style="padding-top:${pad}px;flex-shrink:0;border-bottom:1px dashed #333333"></div>`;
const label = (text, pad) => `<div layer-name="${text}" style="${MONO}padding-top:${pad}px;flex-shrink:0;font-size:12px;line-height:16px;letter-spacing:0.08em;color:#8A8A8A">${text}</div>`;
const navRow = (icon, name, count, selected) => `<div layer-name="${name}" style="display:flex;align-items:center;gap:12px;height:30px;flex-shrink:0;padding:0 4px 0 4px;border:1px solid ${selected ? '#2D2D2D' : 'transparent'};border-radius:7px;${selected ? 'background-color:#141414;box-shadow:inset 0 1px 0 rgba(255,255,255,0.06);' : ''}">${line(I[icon], 16, selected ? '#FFFFFF' : '#9A9A9A', 1.6)}<div style="${SANS}flex-grow:1;font-size:16px;line-height:20px;font-weight:${selected ? 500 : 400};color:${selected ? '#FFFFFF' : '#B8B8B8'}">${name}</div><div style="${MONO}font-size:12px;line-height:16px;color:#8A8A8A">${count}</div></div>`;
const sectionRow = (name, count, selected) => `<div layer-name="${name}" style="display:flex;align-items:center;height:30px;flex-shrink:0;padding:0 4px 0 4px;border:1px solid ${selected ? '#2D2D2D' : 'transparent'};border-radius:7px;${selected ? 'background-color:#141414;box-shadow:inset 0 1px 0 rgba(255,255,255,0.06);' : ''}"><div style="${SANS}flex-grow:1;font-size:16px;line-height:20px;font-weight:${selected ? 500 : 400};color:${selected ? '#FFFFFF' : '#B8B8B8'}">${name}</div><div style="${MONO}font-size:12px;line-height:16px;color:#8A8A8A">${count}</div></div>`;

// 22px site marks, drawn as simple vectors.
const box = (inner, bg = '#000000', stroke = '#444444') => `<svg width="22" height="22" viewBox="0 0 22 22"><rect x="0.5" y="0.5" width="21" height="21" rx="5.5" fill="${bg}" stroke="${stroke}"/>${inner}</svg>`;
const disc = (inner, fill = '#000000', stroke = '#555555') => `<svg width="22" height="22" viewBox="0 0 22 22"><circle cx="11" cy="11" r="10.25" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>${inner}</svg>`;
const textMark = (text, bg, border, size, weight, tracking = '0em') => `<div style="display:flex;align-items:center;justify-content:center;width:22px;height:22px;flex-shrink:0;border-radius:6px;background-color:${bg};border:1px solid ${border}"><div style="${SANS}font-size:${size}px;line-height:${size + 2}px;font-weight:${weight};letter-spacing:${tracking};color:#FFFFFF">${text}</div></div>`;
const MARKS = {
  '60fps': textMark('60', '#000000', '#444444', 13, 800, '-0.08em'),
  Awwwards: textMark('www', '#0A0A0A', '#444444', 7, 700),
  Cosmos: box('<circle cx="11" cy="6.4" r="1.8" fill="#000"/><circle cx="15.4" cy="9.6" r="1.8" fill="#000"/><circle cx="13.7" cy="14.8" r="1.8" fill="#000"/><circle cx="8.3" cy="14.8" r="1.8" fill="#000"/><circle cx="6.6" cy="9.6" r="1.8" fill="#000"/><circle cx="11" cy="11" r="1.2" fill="#000"/>', '#FFFFFF', '#FFFFFF'),
  'Curated Design': box('<circle cx="11" cy="11" r="6" fill="#FFFFFF"/><ellipse cx="11" cy="11" rx="2.6" ry="2.4" fill="#000"/>'),
  Layers: box('<rect x="7.5" y="5.5" width="8" height="9" rx="1.5" fill="#6F6F6F"/><rect x="6" y="7.5" width="8" height="9" rx="1.5" fill="#E6E6E6"/>', '#101010', '#333333'),
  'Minimal Gallery': box('<rect x="6" y="5" width="10" height="12" rx="1.5" fill="none" stroke="#FFFFFF" stroke-width="1.4"/><path d="M4 8.5h2M16 8.5h2M4 13.5h2M16 13.5h2" stroke="#FFFFFF" stroke-width="1.4"/>'),
  Mobbin: box('<path d="M4.5 15.5c0-5.5 3-7.5 5.5-5 2.3-2.6 6.5-1.8 7.5 1.5v3.5h-3v-2.6c0-1.5-2-1.6-2.2 0v2.6h-2.7v-2.6c-.2-1.6-2.2-1.5-2.3 0v2.6z" fill="#000"/>', '#FFFFFF', '#FFFFFF'),
  Saaspo: box('<rect x="6" y="4.5" width="10" height="13" rx="2" fill="none" stroke="#FFFFFF" stroke-width="1.3"/><rect x="8.5" y="7" width="5" height="8" rx="1" fill="none" stroke="#FFFFFF" stroke-width="1.3"/>'),
  SEESAW: disc('<path d="M11 5.5 12.4 9.6 16.5 11 12.4 12.4 11 16.5 9.6 12.4 5.5 11 9.6 9.6z" fill="#FFFFFF"/>', '#111111', '#666666'),
  Supahero: disc('<path d="M11 6.2 16 15H6z" fill="#FFFFFF"/>', '#000000', '#FFFFFF'),
  Imageory: box('', '#FFFFFF', '#FFFFFF'),
  'Backgrounds Supply': `<svg width="22" height="22" viewBox="0 0 22 22"><defs><linearGradient id="bs" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FF6B8E"/><stop offset="1" stop-color="#E4304B"/></linearGradient></defs><rect width="22" height="22" rx="6" fill="url(#bs)"/><path d="M11 5.5v11M6.2 8.2l9.6 5.6M15.8 8.2l-9.6 5.6" stroke="#FFFFFF" stroke-width="1.3" stroke-linecap="round" opacity="0.85"/></svg>`,
  'Venust Backgrounds': `<svg width="22" height="22" viewBox="0 0 22 22"><defs><radialGradient id="vb" cx="0.35" cy="0.35" r="0.8"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#A9B1EA"/></radialGradient></defs><circle cx="11" cy="11" r="10.5" fill="url(#vb)"/><path d="M1 11h20M11 1c3 3 3 17 0 20M11 1c-3 3-3 17 0 20" fill="none" stroke="#7C86C9" stroke-width="0.8"/></svg>`,
  Details: disc('<path d="M6.5 11.5c0-3 2.5-5 5.5-5 2.2 0 3.8 1.2 3.8 3.3 0 1.3-.6 1.9-.6 3 0 1.4 1 1.7 1 2.7-3.2.4-5.7-.1-7.5-1.2-1.4-.8-2.2-1.8-2.2-2.8z" fill="#FFFFFF"/>', '#000000', '#333333'),
  Sombra: `<svg width="22" height="22" viewBox="0 0 22 22"><defs><radialGradient id="sb" cx="0.35" cy="0.35" r="0.8"><stop offset="0" stop-color="#F2F4FA"/><stop offset="1" stop-color="#8E99C4"/></radialGradient></defs><circle cx="11" cy="11" r="10.5" fill="url(#sb)"/><path d="M1 11h20M11 1c3 3 3 17 0 20" fill="none" stroke="#6D78A6" stroke-width="0.8"/></svg>`,
  Dribbble: `<svg width="22" height="22" viewBox="0 0 22 22"><circle cx="11" cy="11" r="10.25" fill="#F9C4DB" stroke="#EA4C89" stroke-width="1.5"/><path d="M3.5 7.5c5 1 11 .5 14.5-2.5M2.5 12c5-2 11-1.5 15 3.5M8 1.5c3 4 5 10 5.5 19" fill="none" stroke="#EA4C89" stroke-width="1.2"/></svg>`,
  Behance: textMark('Bē', '#1769FF', '#1769FF', 10, 800, '-0.02em'),
  'Recent Design': box('<path d="M17 13v4h-4" fill="none" stroke="#FFFFFF" stroke-width="1.5"/>', '#000000', '#444444'),
};
const SITES = [
  ['60fps', 'Recordings of interfaces that move well.'],
  ['Awwwards', 'Awards celebrating exceptional digital web craft.'],
  ['Cosmos', 'Visual moodboarding and creative inspiration engine.'],
  ['Curated Design', 'Web design sorted by aesthetic style.'],
  ['Layers', 'Platform for sharing design work publicly.'],
  ['Minimal Gallery', 'Showcase of minimal and restrained websites.'],
  ['Mobbin', 'Real mobile and web product flows.'],
  ['Saaspo', 'Curated SaaS landing page designs.'],
  ['SEESAW', 'Design inspiration organized by page section.'],
  ['Supahero', 'Curated collection of website hero sections.'],
  ['Imageory', 'Visual gallery pairing images with prompts.'],
  ['Backgrounds Supply', 'Handcrafted website backgrounds ready to use.'],
  ['Venust Backgrounds', 'Free AI-generated backgrounds with original prompts.'],
  ['Details', 'Micro-interaction analysis of top digital products.'],
  ['Sombra', 'Showcase of dark-mode website interfaces.'],
  ['Dribbble', 'Global community sharing design concepts.'],
  ['Behance', 'Adobe showcase for creative portfolios.'],
  ['Recent Design', 'Weekly selection of award-worthy websites.'],
];
const siteRow = ([name, desc]) => `<div layer-name="${name}" style="display:flex;align-items:center;gap:13px;height:34.5px;flex-shrink:0">${MARKS[name]}<div style="display:flex;align-items:center;gap:9px"><div style="${SANS}font-size:16px;line-height:20px;font-weight:500;white-space:nowrap;color:#F2F2F2">${name}</div><div style="${SANS}font-size:12px;line-height:16px;color:#4A4A4A">•</div><div style="${SANS}font-size:16px;line-height:20px;white-space:nowrap;color:#9E9E9E">${desc}</div></div></div>`;

// A dithered pixel globe like the reference avatar: 4px cells, lit from the upper left,
// thinning out toward the rim, with a violet patch. Seeded, so both tools get identical SVG.
function globe() {
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const palette = ['#0E1B33', '#1C3560', '#2D4F86', '#3E68A8', '#5283C4', '#6C9FDA', '#8DBCEB', '#B5D8F7', '#8A7BE0', '#A99CF2'];
  const bayer = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
  const paths = palette.map(() => []);
  const n = 31, cell = 4, c = (n - 1) / 2;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const dx = (x - c) / c, dy = (y - c) / c, r = Math.hypot(dx, dy);
    if (r > 1.02) continue;
    const edge = Math.max(0, (r - 0.62) / 0.4);
    if ((bayer[y % 4][x % 4] + 0.5) / 16 < edge * 0.55) continue;
    const light = Math.max(0, Math.min(1, 0.98 - 0.55 * Math.hypot(dx + 0.35, dy + 0.4) + (rand() - 0.5) * 0.35 - edge * 0.25));
    const violet = Math.hypot(dx + 0.45, dy + 0.1) < 0.26 && rand() > 0.5;
    const i = violet ? (light > 0.55 ? 9 : 8) : Math.min(7, Math.floor(light * 8));
    const size = (bayer[y % 4][x % 4] + 0.5) / 16 < edge * 0.9 ? 3 : 4;
    paths[i].push(`M${x * cell} ${y * cell}h${size}v${size}h-${size}z`);
  }
  return `<svg layer-name="Pixel globe" width="124" height="124" viewBox="0 0 124 124">${paths.map((d, i) => d.length ? `<path fill="${palette[i]}" d="${d.join('')}"/>` : '').join('')}</svg>`;
}

// Hatched rails. repeating-linear-gradient backgrounds are dropped on import, so the hatch is an SVG line field.
const hatch = (() => { let d = ''; for (let y = 0; y <= 1020; y += 7) d += `M0 ${y + 17}L17 ${y}`; return `<svg width="17" height="1000" viewBox="0 0 17 1000"><path d="${d}" stroke="#2B2B2B" stroke-width="1"/></svg>`; })();
const rail = name => `<div layer-name="${name}" style="width:19px;flex-shrink:0;overflow:clip;border-left:1px solid #242424;border-right:1px solid #242424">${hatch}</div>`;

export const ops = [
  ['railL', 'root', rail('Left rail')],
  ['left', 'root', `<div layer-name="Sidebar" style="display:flex;flex-direction:column;width:358px;flex-shrink:0;padding:63px 33px 43px;border-right:1px dashed #2A2A2A"></div>`],
  ['right', 'root', `<div layer-name="Main" style="display:flex;flex-direction:column;flex-grow:1;flex-basis:0px"></div>`],
  ['railR', 'root', rail('Right rail')],
  // Sidebar
  ['avatar', 'left', globe()],
  ['title', 'left', `<div layer-name="Wordmark" style="display:flex;padding-top:27px;flex-shrink:0"><div style="${SANS}font-size:23px;line-height:28px;letter-spacing:-0.01em;color:#F4F4F4">designeer</div><div style="${SANS}font-size:23px;line-height:28px;letter-spacing:-0.01em;color:#8F8F8F">.xyz</div></div>`],
  ['desc', 'left', `<div layer-name="Description" style="${SANS}padding-top:12px;flex-shrink:0;font-size:16px;line-height:26px;color:#E2E2E2">A curated collection of interface craft,<br/>component libraries, AI tools, and<br/>resources for builders.</div>`],
  ['rule1', 'left', dashed(36)],
  ['navLabel', 'left', label('NAVIGATION', 25)],
  ['nav', 'left', `<div layer-name="Navigation" style="display:flex;flex-direction:column;gap:7.5px;padding:15px 6px 0;flex-shrink:0"></div>`],
  ...[['bulb', 'Inspiration', 122, true], ['components', 'Components', 120], ['code', 'Build', 64], ['visuals', 'Visuals', 55], ['tools', 'Utilities', 61], ['users', 'Design Engineers', 132]].map(r => [`nav-${r[1]}`, 'nav', navRow(...r)]),
  ['secLabel', 'left', label('SECTIONS', 44)],
  ['sections', 'left', `<div layer-name="Sections" style="display:flex;flex-direction:column;gap:7.5px;padding:14px 6px 0;flex-shrink:0"></div>`],
  ...[['Design Galleries', 78, true], ['Interface Design', 11], ['Reading', 33]].map(r => [`sec-${r[0]}`, 'sections', sectionRow(...r)]),
  ['rule2', 'left', dashed(71)],
  ['footer', 'left', `<div layer-name="Footer" style="display:flex;align-items:center;justify-content:space-between;padding-top:31px;flex-shrink:0"><div style="display:flex;align-items:center;gap:13px"><div layer-name="Sponsor logo" style="display:flex;align-items:center;justify-content:center;width:30px;height:30px;border:1px solid #2A2A2A;border-radius:4px;background-color:#0A0A0A"><svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="#FF5A1F" stroke-width="1.8"><circle cx="11" cy="11" r="8.5"/><circle cx="11.8" cy="11" r="5.4"/><circle cx="12.4" cy="11" r="2.5"/></svg></div><div layer-name="Advertise" style="display:flex;align-items:center;justify-content:center;width:39px;height:39px;border:1px dashed #2E4A5E;border-radius:9px;background-color:#0D1D28">${line(I.megaphone, 17, '#5AB4F0', 1.6)}</div></div><div style="display:flex;gap:16px"><div style="${SANS}font-size:16px;line-height:20px;color:#9A9A9A">Sponsor</div><div style="${SANS}font-size:16px;line-height:20px;color:#9A9A9A">Info</div></div></div>`],
  // Main column
  ['topbar', 'right', `<div layer-name="Top bar" style="display:flex;align-items:center;justify-content:space-between;height:69px;flex-shrink:0;padding:0 39px 0 41px;border-bottom:1px dashed #2A2A2A"></div>`],
  ['account', 'topbar', `<div layer-name="Account" style="display:flex;align-items:center;gap:9px">${line(I.user, 16)}<div style="${SANS}display:flex;align-items:center;height:23px;padding:0 7px;border:1px solid #2B2B2B;border-radius:6px;background-color:#1A1919;font-size:14px;line-height:18px;color:#BDBDBD">Log in</div><div style="width:13px"></div>${line(I.plus, 16)}</div>`],
  ['tools', 'topbar', `<div layer-name="Tools" style="display:flex;align-items:center;gap:20px"><div style="display:flex;align-items:center;gap:8px">${line(I.search, 16)}<div style="display:flex;gap:4px">${key('⌘')}${key('K')}</div></div>${divider}<div style="display:flex;align-items:center;gap:8px">${line(I.dice, 18)}<div style="display:flex;gap:4px">${key('⌘')}${key('E')}</div></div>${divider}<div style="display:flex;align-items:center;gap:19px">${line(I.stack, 21)}${line(I.devices, 21)}</div></div>`],
  ['sponsorWrap', 'right', `<div layer-name="Sponsor" style="display:flex;flex-direction:column;padding:33px 32px 32px;flex-shrink:0;border-bottom:1px dashed #2A2A2A"></div>`],
  ['card', 'sponsorWrap', `<div layer-name="Sponsor card" style="display:flex;flex-direction:column;padding:21px 25px 22px;border-radius:16px;background-color:#050C10"></div>`],
  ['cardHead', 'card', `<div layer-name="Card title" style="display:flex;align-items:center;justify-content:space-between;height:20px"><div style="display:flex;align-items:center;gap:8px">${line(I.megaphone, 16, '#5AB4F0', 1.6)}<div style="${SANS}font-size:16px;line-height:20px;font-weight:500;color:#FFFFFF">Loops</div></div><div style="${MONO}font-size:12px;line-height:16px;letter-spacing:0.06em;color:#4FA9E6">SPONSORED</div></div>`],
  ['cardBody', 'card', `<div layer-name="Card copy" style="${SANS}padding-top:8px;font-size:16px;line-height:26px;color:#B5B5B5">Marketing and transactional email for SaaS, from onboarding to<br/>product launches.</div>`],
  ['cardLink', 'card', `<div layer-name="Visit site" style="display:flex;align-items:center;gap:6px;padding-top:15px"><div style="${SANS}font-size:16px;line-height:20px;font-weight:500;color:#5AB4F0">Visit site</div>${line(I.arrow, 13, '#5AB4F0', 1.8)}</div>`],
  ['listWrap', 'right', `<div layer-name="Design Galleries" style="display:flex;flex-direction:column;padding:34px 32px 20px;flex-shrink:0"></div>`],
  ['listHead', 'listWrap', `<div layer-name="Section heading" style="display:flex;align-items:center;gap:13px;height:24px"><div style="${MONO}font-size:12px;line-height:16px;color:#8A8A8A">01</div><div style="display:flex;align-items:center;gap:12px"><div style="${SANS}font-size:18px;line-height:24px;font-weight:500;letter-spacing:-0.01em;color:#FFFFFF">Design Galleries</div><div style="${SANS}font-size:16px;line-height:20px;color:#8F8F8F">Design galleries, interface patterns, and web inspiration.</div></div></div>`],
  ['rows', 'listWrap', `<div layer-name="Sites" style="display:flex;flex-direction:column;padding-top:14px"></div>`],
  ...SITES.map(site => [`row-${site[0]}`, 'rows', siteRow(site)]),
];
