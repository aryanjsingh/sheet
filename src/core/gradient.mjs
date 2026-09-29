// Gradients in canonical form: each gradient is parsed into a model and written back canonically:
//   linear-gradient(#F00, #00F)                 → linear-gradient(in oklab 180deg, oklab(62.8% 0.225 0.126) 0%, oklab(45.2% -0.032 -0.312) 100%)
//   linear-gradient(to right, …)                → … 90deg …   (to bottom right → 135deg)
//   radial-gradient(circle at 50% 40%, …)       → radial-gradient(circle farthest-corner at 50% 40% in oklab, …)
//   radial-gradient(ellipse 40px 20px at top left, …) → radial-gradient(circle farthest-corner at 50% 50% in oklab, …)
//   conic-gradient(from 90deg at 30% 30%, …)    → conic-gradient(in oklab from 90deg at 30% 30%, …)
// Stop positions are always written; colors become oklab(L% a b / A%); var(--token) is kept.
// A gradient that can't be read becomes a solid backgroundColor of its first color; repeating
// gradients are dropped.

const NAMED = {
  aliceblue: 'f0f8ff', antiquewhite: 'faebd7', aqua: '00ffff', aquamarine: '7fffd4', azure: 'f0ffff', beige: 'f5f5dc', bisque: 'ffe4c4', black: '000000', blanchedalmond: 'ffebcd', blue: '0000ff', blueviolet: '8a2be2', brown: 'a52a2a', burlywood: 'deb887', cadetblue: '5f9ea0', chartreuse: '7fff00', chocolate: 'd2691e', coral: 'ff7f50', cornflowerblue: '6495ed', cornsilk: 'fff8dc', crimson: 'dc143c', cyan: '00ffff', darkblue: '00008b', darkcyan: '008b8b', darkgoldenrod: 'b8860b', darkgray: 'a9a9a9', darkgreen: '006400', darkgrey: 'a9a9a9', darkkhaki: 'bdb76b', darkmagenta: '8b008b', darkolivegreen: '556b2f', darkorange: 'ff8c00', darkorchid: '9932cc', darkred: '8b0000', darksalmon: 'e9967a', darkseagreen: '8fbc8f', darkslateblue: '483d8b', darkslategray: '2f4f4f', darkslategrey: '2f4f4f', darkturquoise: '00ced1', darkviolet: '9400d3', deeppink: 'ff1493', deepskyblue: '00bfff', dimgray: '696969', dimgrey: '696969', dodgerblue: '1e90ff', firebrick: 'b22222', floralwhite: 'fffaf0', forestgreen: '228b22', fuchsia: 'ff00ff', gainsboro: 'dcdcdc', ghostwhite: 'f8f8ff', gold: 'ffd700', goldenrod: 'daa520', gray: '808080', green: '008000', greenyellow: 'adff2f', grey: '808080', honeydew: 'f0fff0', hotpink: 'ff69b4', indianred: 'cd5c5c', indigo: '4b0082', ivory: 'fffff0', khaki: 'f0e68c', lavender: 'e6e6fa', lavenderblush: 'fff0f5', lawngreen: '7cfc00', lemonchiffon: 'fffacd', lightblue: 'add8e6', lightcoral: 'f08080', lightcyan: 'e0ffff', lightgoldenrodyellow: 'fafad2', lightgray: 'd3d3d3', lightgreen: '90ee90', lightgrey: 'd3d3d3', lightpink: 'ffb6c1', lightsalmon: 'ffa07a', lightseagreen: '20b2aa', lightskyblue: '87cefa', lightslategray: '778899', lightslategrey: '778899', lightsteelblue: 'b0c4de', lightyellow: 'ffffe0', lime: '00ff00', limegreen: '32cd32', linen: 'faf0e6', magenta: 'ff00ff', maroon: '800000', mediumaquamarine: '66cdaa', mediumblue: '0000cd', mediumorchid: 'ba55d3', mediumpurple: '9370db', mediumseagreen: '3cb371', mediumslateblue: '7b68ee', mediumspringgreen: '00fa9a', mediumturquoise: '48d1cc', mediumvioletred: 'c71585', midnightblue: '191970', mintcream: 'f5fffa', mistyrose: 'ffe4e1', moccasin: 'ffe4b5', navajowhite: 'ffdead', navy: '000080', oldlace: 'fdf5e6', olive: '808000', olivedrab: '6b8e23', orange: 'ffa500', orangered: 'ff4500', orchid: 'da70d6', palegoldenrod: 'eee8aa', palegreen: '98fb98', paleturquoise: 'afeeee', palevioletred: 'db7093', papayawhip: 'ffefd5', peachpuff: 'ffdab9', peru: 'cd853f', pink: 'ffc0cb', plum: 'dda0dd', powderblue: 'b0e0e6', purple: '800080', rebeccapurple: '663399', red: 'ff0000', rosybrown: 'bc8f8f', royalblue: '4169e1', saddlebrown: '8b4513', salmon: 'fa8072', sandybrown: 'f4a460', seagreen: '2e8b57', seashell: 'fff5ee', sienna: 'a0522d', silver: 'c0c0c0', skyblue: '87ceeb', slateblue: '6a5acd', slategray: '708090', slategrey: '708090', snow: 'fffafa', springgreen: '00ff7f', steelblue: '4682b4', tan: 'd2b48c', teal: '008080', thistle: 'd8bfd8', tomato: 'ff6347', turquoise: '40e0d0', violet: 'ee82ee', wheat: 'f5deb3', white: 'ffffff', whitesmoke: 'f5f5f5', yellow: 'ffff00', yellowgreen: '9acd32',
};

const num = (s, pct = 1) => s.endsWith('%') ? parseFloat(s) / 100 * pct : parseFloat(s);
const clamp01 = v => Math.min(1, Math.max(0, v));
const args = inner => inner.replace(/[,/]/g, ' ').trim().split(/\s+/);

function hueToDeg(h) {
  if (/turn$/.test(h)) return parseFloat(h) * 360;
  if (/rad$/.test(h)) return parseFloat(h) * 180 / Math.PI;
  if (/grad$/.test(h)) return parseFloat(h) * 0.9;
  return parseFloat(h);
}

// Any CSS color → { srgb: [r,g,b] 0–1 } or { oklab: [L,a,b] } plus alpha; null if unsupported.
export function parseColor(value) {
  const v = value.trim().toLowerCase();
  if (v === 'transparent') return { srgb: [0, 0, 0], alpha: 0 };
  let m = v.match(/^#([0-9a-f]{3,8})$/);
  if (m || NAMED[v]) {
    let h = m ? m[1] : NAMED[v];
    if (h.length === 3 || h.length === 4) h = [...h].map(c => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    const n = [0, 2, 4, 6].map(i => parseInt(h.slice(i, i + 2) || 'ff', 16) / 255);
    return { srgb: n.slice(0, 3), alpha: n[3] };
  }
  m = v.match(/^(rgba?|hsla?|oklab|oklch)\((.*)\)$/);
  if (!m) return null;
  const a = args(m[2]);
  const alpha = a[3] === undefined ? 1 : clamp01(num(a[3]));
  if (m[1].startsWith('rgb')) return { srgb: a.slice(0, 3).map(x => clamp01(x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x) / 255)), alpha };
  if (m[1].startsWith('hsl')) {
    const h = ((hueToDeg(a[0]) % 360) + 360) % 360, s = clamp01(num(a[1])), l = clamp01(num(a[2]));
    const f = n => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
    return { srgb: [f(0), f(8), f(4)], alpha };
  }
  if (m[1] === 'oklab') return { oklab: [num(a[0]), num(a[1], 0.4), num(a[2], 0.4)], alpha };
  const L = num(a[0]), C = num(a[1], 0.4), H = hueToDeg(a[2]) * Math.PI / 180;
  return { oklab: [L, C * Math.cos(H), C * Math.sin(H)], alpha };
}

const toLinear = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const toGamma = c => c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
// CSS Color 4 matrices (sRGB → XYZ D65 → OKLab).
function srgbToOklab(rgb) {
  const [r, g, b] = rgb.map(c => toLinear(Math.round(c * 255) / 255)); // quantized to 8-bit first
  const x = 506752 / 1228815 * r + 87881 / 245763 * g + 12673 / 70218 * b;
  const y = 87098 / 409605 * r + 175762 / 245763 * g + 12673 / 175545 * b;
  const z = 7918 / 409605 * r + 87881 / 737289 * g + 1001167 / 1053270 * b;
  const l = Math.cbrt(0.8190224379967030 * x + 0.3619062600528904 * y - 0.1288737815209879 * z);
  const m = Math.cbrt(0.0329836539323885 * x + 0.9292868615863434 * y + 0.0361446663506424 * z);
  const s = Math.cbrt(0.0481771893596242 * x + 0.2642395317527308 * y + 0.6335478284694309 * z);
  return [0.2104542683093140 * l + 0.7936177747023054 * m - 0.0040720430116193 * s, 1.9779985324311684 * l - 2.4285922420485799 * m + 0.4505937096174110 * s, 0.0259040424655478 * l + 0.7827717124575296 * m - 0.8086757549230774 * s];
}
function oklabToSrgb([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(c => clamp01(toGamma(c)));
}

const trim = (n, digits) => { const s = n.toFixed(digits); return s.includes('.') ? s.replace(/\.?0+$/, '') : s; };
const ab = n => { const r = Math.sign(n) * Math.round(Math.abs(n) * 1e3) / 1e3; return r === 0 ? '0' : r.toFixed(3); };

// Colors are converted with Chromium's math (float32, skcms matrices), which differs from the spec
// math in the last digit (lime b: Chromium 0.179502 → 0.180, spec 0.179498 → 0.179). The server
// fills this cache from headless Chromium before each write; the spec math is only a fallback.
export const chromiumOklab = new Map(); // 'RRGGBB' → [L, a, b]
const hex6 = rgb => rgb.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

// Every sRGB color written inside a gradient in \`text\`, as 'RRGGBB' keys missing from the cache.
export function uncachedGradientColors(text) {
  const keys = new Set();
  for (const m of text.matchAll(/gradient\(/gi)) {
    let depth = 0, i = m.index + m[0].length - 1, end = i;
    for (; end < text.length; end++) { if (text[end] === '(') depth++; if (text[end] === ')' && !--depth) break; }
    const body = text.slice(i + 1, end);
    for (const t of body.match(/#[0-9a-f]{3,8}\b|(?:rgba?|hsla?)\([^)]*\)|\b[a-z]{3,20}\b/gi) || []) {
      const c = parseColor(t);
      if (c?.srgb) { const k = hex6(c.srgb); if (!chromiumOklab.has(k)) keys.add(k); }
    }
  }
  return [...keys];
}
export function toOklabString(color) {
  const [L, a, b] = color.oklab || chromiumOklab.get(hex6(color.srgb)) || srgbToOklab(color.srgb);
  const alpha = color.alpha ?? 1;
  return `oklab(${trim(L * 100, 1)}% ${ab(a)} ${ab(b)}${alpha < 1 ? ` / ${trim(alpha * 100, 1)}%` : ''})`;
}
// OKLab/OKLCH colors outside sRGB (a hex value would clip them) stay in OKLCH, written as
// "oklch(60% 0.200 250)".
export function outOfSrgb(color) {
  if (!color?.oklab) return false;
  const [L, a, b] = color.oklab;
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].some(c => c < -0.001 || c > 1.001);
}
export function toOklchString(color) {
  const [L, a, b] = color.oklab;
  const C = Math.hypot(a, b), H = ((Math.atan2(b, a) * 180 / Math.PI) + 360) % 360;
  const alpha = color.alpha ?? 1;
  return `oklch(${trim(L * 100, 2)}% ${C.toFixed(3)} ${trim(H, 2)}${alpha < 1 ? ` / ${trim(alpha * 100, 1)}%` : ''})`;
}

export function toHex(color) {
  const rgb = color.srgb || oklabToSrgb(color.oklab);
  const alpha = color.alpha ?? 1;
  const hex = [...rgb, ...(alpha < 1 ? [alpha] : [])].map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  return `#${hex}`;
}

// ---- gradient parsing ----
export function splitCommas(value) {
  const parts = []; let depth = 0, cur = '';
  for (const c of value) { if (c === '(') depth++; if (c === ')') depth--; if (c === ',' && !depth) { parts.push(cur.trim()); cur = ''; } else cur += c; }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
const splitSpaces = value => { const out = []; let depth = 0, cur = ''; for (const c of value) { if (c === '(') depth++; if (c === ')') depth--; if (/\s/.test(c) && !depth) { if (cur) out.push(cur); cur = ''; } else cur += c; } if (cur) out.push(cur); return out; };

const SIDES = { top: 0, right: 90, bottom: 180, left: 270, 'top right': 45, 'right top': 45, 'bottom right': 135, 'right bottom': 135, 'bottom left': 225, 'left bottom': 225, 'top left': 315, 'left top': 315 };
function angle(token) {
  const m = token.match(/^(-?[\d.]+)(deg|turn|rad|grad)?$/);
  if (!m) return null;
  return trim(hueToDeg(token), 4);
}

// Resolve a stop color: var() stays when it names a known token, otherwise its fallback is used.
function stopColor(raw, tokens) {
  const v = raw.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/);
  if (v) {
    if (!v[2] || tokens?.has(v[1])) return `var(${v[1]})`;
    return stopColor(v[2].trim(), tokens);
  }
  const c = parseColor(raw);
  return c ? toOklabString(c) : null;
}

function parseStops(list, tokens) {
  const stops = [];
  for (const part of list) {
    const t = splitSpaces(part);
    const color = stopColor(t[0], tokens);
    if (!color) return null;
    if (t.length > 2) return null;
    stops.push({ color, pos: t[1] ? (/^-?[\d.]+%$/.test(t[1]) ? parseFloat(t[1]) : t[1]) : null });
  }
  if (stops.length < 2 && !stops.some(s => s.color.startsWith('var('))) return stops.length ? stops : null;
  const numeric = stops.every(s => s.pos === null || typeof s.pos === 'number');
  if (!numeric) return stops.map(s => ({ ...s, pos: s.pos ?? '' }));
  if (stops[0].pos === null) stops[0].pos = 0;
  if (stops.at(-1).pos === null) stops.at(-1).pos = 100;
  for (let i = 1; i < stops.length - 1; i++) {
    if (stops[i].pos !== null) continue;
    let j = i; while (stops[j].pos === null) j++;
    const from = stops[i - 1].pos, to = stops[j].pos, n = j - i + 1;
    for (let k = i; k < j; k++) stops[k].pos = from + (to - from) * (k - i + 1) / n;
  }
  return stops;
}
const stopString = stops => stops.map(s => s.pos === '' ? s.color : `${s.color} ${typeof s.pos === 'number' ? `${trim(s.pos, 4)}%` : s.pos}`).join(', ');

function position(tokens) {
  const pct = tokens.filter(t => /^-?[\d.]+%$/.test(t));
  return pct.length === 2 && tokens.length === 2 ? `${pct[0]} ${pct[1]}` : '50% 50%';
}

function layer(value, tokens) {
  const m = value.match(/^(repeating-)?(linear|radial|conic)-gradient\((.*)\)$/is);
  if (!m) return { ok: false };
  if (m[1]) return { drop: true };
  const parts = splitCommas(m[3]);
  const first = parts[0].replace(/\bin\s+(oklab|oklch|srgb|srgb-linear|hsl|hwb|lab|lch|display-p3|xyz\S*)(\s+(shorter|longer|increasing|decreasing)\s+hue)?\b/i, '').trim();
  const firstIsStop = !!stopColor(splitSpaces(first)[0] || '', tokens);
  const config = firstIsStop ? '' : first;
  const stops = parseStops(firstIsStop ? [first, ...parts.slice(1)] : parts.slice(1), tokens);
  // Token colors in gradients are kept as written, with \`in oklab\` added.
  if (stops?.some(s => s.color.startsWith('var('))) return { ok: true, css: /\bin\s+oklab\b/i.test(m[3]) ? value : value.replace(/^((?:linear|radial|conic)-gradient\()/i, '$1in oklab ') };
  if (!stops) return { ok: false, first: parts.map(p => splitSpaces(p)[0]).find(t => parseColor(t)) };
  if (m[2] === 'linear') {
    let deg = '180';
    if (config) {
      const side = config.match(/^to\s+(.+)$/i);
      deg = side ? SIDES[side[1].toLowerCase().replace(/\s+/g, ' ')] : angle(config);
      if (deg === undefined || deg === null) return { ok: false, first: stops[0].color };
    }
    return { ok: true, css: `linear-gradient(in oklab ${deg}deg, ${stopString(stops)})` };
  }
  if (m[2] === 'radial') {
    const at = config.match(/\bat\s+(.+)$/i);
    return { ok: true, css: `radial-gradient(circle farthest-corner at ${at ? position(splitSpaces(at[1])) : '50% 50%'} in oklab, ${stopString(stops)})` };
  }
  const from = config.match(/\bfrom\s+(\S+)/i), at = config.match(/\bat\s+(.+)$/i);
  const deg = from ? angle(from[1]) : '0';
  // The conic center's y is flipped twice (1 - (1 - y)), so 30% prints as 30.000000000000004%.
  const [cx, cy] = (at ? position(splitSpaces(at[1])) : '50% 50%').split(' ').map(parseFloat);
  return { ok: true, css: `conic-gradient(in oklab from ${deg ?? 0}deg at ${cx}% ${(1 - (1 - cy / 100)) * 100}%, ${stopString(stops)})` };
}

// backgroundImage value → styles to store. `tokens` is a Set of defined token names.
export function normalizeBackgroundImage(value, tokens) {
  if (!/gradient\(/i.test(value)) return { backgroundImage: value };
  const layers = splitCommas(value);
  const out = [];
  for (const l of layers) {
    if (!/gradient\(/i.test(l)) { out.push(l); continue; }
    const r = layer(l, tokens);
    if (r.drop) continue;
    if (!r.ok) {
      const c = r.first && parseColor(r.first.replace(/^oklab/, 'oklab'));
      return c ? { backgroundColor: toHex(c) } : {};
    }
    out.push(r.css);
  }
  return out.length ? { backgroundImage: out.join(', ') } : {};
}
