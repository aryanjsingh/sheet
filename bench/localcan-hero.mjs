// LocalCan hero + dashboard, rebuilt from the user's reference at the site's native 1440px scale
// (the reference PNG is a 1200px downscale, so reference coordinates × 1.2).
// Every op is one visual group, written through the MCP exactly as an agent would.
export const artboard = {
  name: 'LocalCan — Hero',
  styles: { width: '1440px', height: '1080px', display: 'flex', flexDirection: 'column', alignItems: 'center', backgroundColor: '#121212', position: 'relative', overflow: 'hidden', paddingBottom: '40px' },
};

const F = 'font-family:Inter;';
const icon = {
  zap: '<svg width="12" height="12" viewBox="0 0 24 24" fill="#F5C542"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
  lock: c => `<svg width="10" height="11" viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="2.6" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`,
  star: '<svg width="14" height="14" viewBox="0 0 24 24" fill="#FFD75A"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>',
  db: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#8C8C8C" stroke-width="1.8"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>',
  globe: (fill, stroke) => `<svg width="13" height="13" viewBox="0 0 24 24" fill="${fill}" stroke="${stroke}" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><path d="M2 12h20" fill="none"/><path d="M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20z" fill="none"/></svg>`,
  chevron: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#8C8C8C" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  forward: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#7A7A7A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4v7a4 4 0 0 0 4 4h12"/><path d="m15 10 5 5-5 5"/></svg>',
  more: '<svg width="14" height="14" viewBox="0 0 24 24" fill="#7A7A7A"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
  layers: c => `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round"><path d="m12 3 9 4.5-9 4.5-9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/></svg>`,
  file: '<svg width="12" height="12" viewBox="0 0 24 24" fill="#D8D8D8"><path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/></svg>',
};
const toggle = on => `<div layer-name="Toggle ${on ? 'on' : 'off'}" style="display:flex;align-items:center;justify-content:${on ? 'flex-end' : 'flex-start'};width:24px;height:14px;padding:2px;border-radius:7px;flex-shrink:0;background-color:${on ? '#34C759' : '#4A4A4C'}"><div style="width:10px;height:10px;border-radius:5px;background-color:${on ? '#FFFFFF' : '#C9C9CB'}"></div></div>`;
const pill = (name, host, suffix, color, bg, left, top, rotate, lock = true) =>
  `<div layer-name="${name}" style="position:absolute;left:${left}px;top:${top}px;display:flex;align-items:center;gap:4px;padding:2px 8px;border:1.5px solid ${color};border-radius:12px;background-color:${bg};transform:rotate(${rotate}deg)">${lock ? icon.lock(color) : ''}<div style="display:flex"><div style="${F}font-size:12px;line-height:16px;font-weight:600;color:${color}">${host}</div><div style="${F}font-size:12px;line-height:16px;font-weight:500;color:${color};opacity:0.7">${suffix}</div></div></div>`;
const sideItem = (name, count, selected) =>
  `<div layer-name="${name}" style="display:flex;align-items:center;gap:8px;height:23px;padding:0 8px;border-radius:5px;${selected ? 'background-color:#333335;' : ''}"><div style="width:5px;height:5px;border-radius:3px;flex-shrink:0;background-color:#5FBF7A"></div><div style="${F}flex-grow:1;font-size:10px;line-height:12px;font-weight:500;color:#E6E6E6">${name}</div><div style="${F}font-size:10px;line-height:12px;color:#8A8A8A">${count}</div></div>`;
const cardHeader = name =>
  `<div layer-name="Header" style="display:flex;align-items:center;gap:12px;height:44px;padding:0 12px 0 14px;border-bottom:1px solid #2B2B2B">${icon.db}<div style="${F}flex-grow:1;font-size:13px;line-height:16px;color:#DCDCDC">${name}</div><div style="${F}font-size:9px;line-height:12px;color:#8A8A8A">Certificate ↓</div>${icon.more}</div>`;
const route = ({ host, suffix, url, target, bold, port, published, last }) =>
  `<div layer-name="${host}${suffix}" style="display:flex;align-items:center;height:42px;padding:0 12px 0 14px;${last ? '' : 'border-bottom:1px solid #2B2B2B;'}">` +
  `<div style="${F}width:34px;flex-shrink:0;font-size:9px;line-height:12px;color:#7A7A7A">https</div>` +
  `<div style="display:flex;width:92px;flex-shrink:0"><div style="${F}font-size:9px;line-height:12px;font-weight:600;color:${published ? '#F0F0F0' : '#9A9A9A'}">${host}</div><div style="${F}font-size:9px;line-height:12px;color:#8A8A8A">${suffix}</div></div>` +
  `<div style="display:flex;justify-content:flex-end;width:132px;flex-shrink:0"><div style="display:flex;align-items:center;gap:5px;height:22px;padding:0 7px 0 5px;border-radius:11px;background-color:#2A2A2A">${url ? icon.globe('#2F6FEB', '#9CC0FF') : icon.globe('none', '#6E6E6E')}${url ? `<div style="${F}font-size:8px;line-height:12px;font-weight:600;white-space:nowrap;color:#E2E2E2">${url}</div>` : ''}${icon.chevron}</div></div>` +
  `<div style="display:flex;align-items:center;gap:4px;width:124px;flex-shrink:0;padding-left:12px">${icon.forward}<div style="display:flex"><div style="${F}font-size:9px;line-height:12px;color:#8A8A8A">http://</div><div style="${F}font-size:9px;line-height:12px;font-weight:600;color:#E6E6E6">${bold}</div><div style="${F}font-size:9px;line-height:12px;color:#8A8A8A">${port}</div></div></div>` +
  `<div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-grow:1"><div style="${F}font-size:9px;line-height:12px;font-weight:500;white-space:nowrap;color:${published ? '#D0D0D0' : '#8A8A8A'}">${published ? 'Published' : 'Not published'}</div>${toggle(published)}</div>` +
  `<div style="display:flex;justify-content:flex-end;width:24px;flex-shrink:0">${icon.more}</div></div>`;
const card = name => `<div layer-name="${name}" style="display:flex;flex-direction:column;width:100%;flex-shrink:0;border:1px solid #2B2B2B;border-radius:8px;background-color:#232323;overflow:hidden"></div>`;

export const ops = [
  // Top bar
  ['nav', 'root', `<div layer-name="Top bar" style="display:flex;align-items:flex-start;width:100%;height:36px;padding:14px 192px 0;flex-shrink:0"><div style="flex-grow:1;flex-basis:0"></div></div>`],
  ['announce', 'nav', `<div layer-name="Announcement" style="display:flex;align-items:center;gap:6px;height:22px;padding:0 6px 0 3px;border:1px solid #2C4225;border-radius:5px;background-color:#18221A"><div style="${F}padding:1px 4px;border-radius:3px;background-color:#B3E0A8;font-size:11px;line-height:14px;font-weight:600;color:#1C3A17">New</div><div style="${F}font-size:11px;line-height:14px;font-weight:500;color:#A9CC9C">Announcing LocalCan 2.1!</div>${icon.zap}</div>`],
  ['navlinks', 'nav', `<div layer-name="Nav" style="display:flex;justify-content:flex-end;flex-grow:1;flex-basis:0"><div style="display:flex;gap:18px;padding:5px 12px;border-radius:14px;background-color:#0B0B0B"><div style="${F}font-size:11px;line-height:14px;font-weight:500;color:#EDEDED">Docs</div><div style="${F}font-size:11px;line-height:14px;font-weight:500;color:#EDEDED">Changelog</div></div></div>`],
  // Hero
  ['brand', 'root', `<div layer-name="Brand" style="display:flex;flex-direction:column;align-items:center;gap:8px;padding-top:43px;flex-shrink:0"><div layer-name="App icon" style="display:flex;align-items:center;justify-content:center;width:60px;height:60px;border:1px solid #2E2C33;border-radius:14px;background-color:#222125"><svg width="28" height="36" viewBox="0 0 28 36" fill="none"><defs><linearGradient id="lc" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#B26BFF"/><stop offset="0.55" stop-color="#F06AA8"/><stop offset="1" stop-color="#FFA36B"/></linearGradient></defs><ellipse cx="14" cy="7" rx="11" ry="5" stroke="url(#lc)" stroke-width="3"/><path d="M3 7v22c0 2.76 4.92 5 11 5s11-2.24 11-5V7" stroke="url(#lc)" stroke-width="3"/><path d="M3 29c0-2.76 4.92-5 11-5s11 2.24 11 5" stroke="url(#lc)" stroke-width="3"/></svg></div><div style="display:flex;align-items:flex-start;gap:1px"><div style="${F}font-size:17px;line-height:20px;font-weight:600;letter-spacing:-0.02em;color:#FFFFFF">LocalCan</div><div style="${F}font-size:6px;line-height:8px;font-weight:600;color:#BDBDBD">TM</div></div></div>`],
  ['headline', 'root', `<div layer-name="Headline" style="${F}padding-top:53px;flex-shrink:0;font-size:57px;line-height:54px;font-weight:700;letter-spacing:-0.02em;text-align:center;color:#EEF3D6">Develop your apps<br/>with .local domains</div>`],
  ['subtitle', 'root', `<div layer-name="Subtitle" style="${F}padding-top:11px;flex-shrink:0;font-size:18px;line-height:26px;color:#C9C9C9">…and persistent Public URLs</div>`],
  ['cta', 'root', `<div layer-name="Actions" style="display:flex;gap:12px;padding-top:33px;flex-shrink:0"><div layer-name="Buy" style="display:flex;align-items:center;gap:5px;height:40px;padding:0 18px;border-radius:20px;background-image:linear-gradient(90deg,#D9E3B4 0%,#FBFCF4 100%)"><div style="${F}font-size:14px;line-height:18px;font-weight:600;color:#1A1A1A">Buy $39</div><div style="${F}font-size:14px;line-height:18px;font-weight:600;color:#8E8E8E;text-decoration:line-through">$50</div></div><div layer-name="Download Trial" style="display:flex;align-items:center;height:40px;padding:0 18px;border-radius:20px;background-color:#2A2A2A"><div style="${F}font-size:14px;line-height:18px;font-weight:500;color:#EDEDED">Download Trial</div></div></div>`],
  ['rating', 'root', `<div layer-name="Rating" style="display:flex;flex-direction:column;align-items:center;gap:6px;padding-top:31px;flex-shrink:0"><div style="display:flex;align-items:center;gap:3px">${icon.star.repeat(5)}<div style="${F}padding-left:3px;font-size:14px;line-height:18px;font-weight:600;color:#F2F2F2">4.8</div></div><div style="${F}font-size:13px;line-height:18px;color:#BDBDBD">From in-app review form</div></div>`],
  // Floating domain pills (decorative, absolutely positioned)
  ['pill-portfolio', 'root', pill('portfolio.local', 'portfolio', '.local', '#E0703E', '#1E120C', 461, 164, 5, false)],
  ['pill-journal', 'root', pill('app.journal.local', 'app.journal', '.local', '#A3C45E', '#141A0C', 900, 164, -8)],
  ['pill-myapp', 'root', pill('myapp.local', 'myapp', '.local', '#9C74E6', '#171221', 423, 354, -8)],
  ['pill-api', 'root', pill('api-22.localcan.dev', 'api-22', '.localcan.dev', '#3DA9C9', '#0B171B', 896, 360, 20)],
  // Dashboard window
  ['product', 'root', `<div layer-name="Product" style="display:flex;padding-top:41px;flex-shrink:0"></div>`],
  ['window', 'product', `<div layer-name="Dashboard window" style="position:relative;display:flex;width:710px;height:442px;flex-shrink:0;border:1px solid #2C2C2E;border-radius:10px;background-color:#1E1E1E;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,0.45)"></div>`],
  ['sidebar', 'window', `<div layer-name="Sidebar" style="display:flex;flex-direction:column;width:152px;height:100%;flex-shrink:0;padding:10px 8px 10px;background-color:#262626;border-right:1px solid #2E2E2E"><div layer-name="Traffic lights" style="display:flex;gap:4px;padding:0 2px 12px"><div style="width:9px;height:9px;border:1px solid #5C5C5C;border-radius:5px"></div><div style="width:9px;height:9px;border:1px solid #5C5C5C;border-radius:5px"></div><div style="width:9px;height:9px;border:1px solid #5C5C5C;border-radius:5px"></div></div></div>`],
  ['side-domains', 'sidebar', `<div layer-name="Domains" style="display:flex;flex-direction:column;gap:0px"><div style="${F}padding:0 4px 6px;font-size:9px;line-height:12px;font-weight:500;color:#9A9A9A">Domains</div>${sideItem('All', 4, true)}${sideItem('Next', 1)}${sideItem('Roadmap', 1)}${sideItem('Vite', 2)}</div>`],
  ['side-proxy', 'sidebar', `<div layer-name="Reverse proxy" style="display:flex;flex-direction:column;padding-top:22px"><div style="${F}padding:0 4px 6px;font-size:9px;line-height:12px;font-weight:500;color:#9A9A9A">Reverse proxy</div><div style="display:flex;align-items:center;gap:7px;height:23px;padding:0 4px">${icon.layers('#8A8A8A')}<div style="${F}flex-grow:1;font-size:10px;line-height:12px;color:#8A8A8A">http</div>${toggle(false)}</div><div style="display:flex;align-items:center;gap:7px;height:23px;padding:0 4px">${icon.layers('#CFCFCF')}<div style="${F}flex-grow:1;font-size:10px;line-height:12px;font-weight:500;color:#E6E6E6">https</div>${toggle(true)}</div></div>`],
  ['side-cert', 'sidebar', `<div layer-name="Root certificate" style="display:flex;flex-direction:column;flex-grow:1;padding-top:22px"><div style="${F}padding:0 4px 6px;font-size:9px;line-height:12px;font-weight:500;color:#9A9A9A">Root certificate</div><div style="display:flex;align-items:center;gap:7px;height:23px;padding:0 4px">${icon.file}<div style="${F}flex-grow:1;font-size:10px;line-height:12px;font-weight:500;color:#E6E6E6">RootCA.pem</div>${icon.more}</div></div>`],
  ['side-add', 'sidebar', `<div layer-name="Add domain" style="${F}padding:0 4px;font-size:9px;line-height:12px;color:#9A9A9A">+ Add domain</div>`],
  ['main', 'window', `<div layer-name="Domains list" style="display:flex;flex-direction:column;gap:16px;flex-grow:1;height:100%;padding:36px 14px 0"><div style="${F}padding:0 6px 8px;font-size:15px;line-height:18px;font-weight:600;color:#FFFFFF">Domains</div></div>`],
  ['card-next', 'main', card('Next')],
  ['card-next-head', 'card-next', cardHeader('Next')],
  ['card-next-row', 'card-next', route({ host: 'next', suffix: '.local', url: 'next-08.localcan.dev', bold: '127.0.0.1', port: ':3002', published: true, last: true })],
  ['card-roadmap', 'main', card('Roadmap')],
  ['card-roadmap-head', 'card-roadmap', cardHeader('Roadmap')],
  ['card-roadmap-row', 'card-roadmap', route({ host: 'roadmap', suffix: '.local', url: 'roadmap-30.localcan.dev', bold: 'localhost', port: ':3000', published: true, last: true })],
  ['card-vite', 'main', card('Vite')],
  ['card-vite-head', 'card-vite', cardHeader('Vite')],
  ['card-vite-row', 'card-vite', route({ host: 'vite', suffix: '.local', url: 'vite-89.localcan.dev', bold: 'localhost', port: ':5173', published: true })],
  ['card-vite-row2', 'card-vite', route({ host: 'www.vite', suffix: '.local', url: null, bold: '127.0.0.1', port: ':4173', published: false, last: true })],
  ['feedback', 'window', `<div layer-name="Feedback" style="${F}position:absolute;right:14px;bottom:6px;font-size:8px;line-height:10px;color:#6A6A6A">Feedback</div>`],
  // Caption
  ['caption', 'root', `<div layer-name="Caption" style="display:flex;align-items:center;gap:4px;padding-top:31px;flex-shrink:0"><div style="${F}font-size:12px;line-height:18px;color:#9E9E9E">See why LocalCan is</div><div style="${F}font-size:12px;line-height:18px;color:#93C47D;text-decoration:underline">#1 Ngrok alternative</div><div style="${F}font-size:12px;line-height:18px;color:#9E9E9E">for development</div></div>`],
];
