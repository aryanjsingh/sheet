// Font resolution: Google Fonts (with every registered variable axis, so optical sizing matches
// the canvas) and fonts installed on this machine (via fontconfig when available).
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isGenericFamily } from '../core/css.mjs';

const run = promisify(execFile);
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const REGISTERED_AXES = ['opsz', 'slnt', 'wdth', 'wght']; // alphabetical, as the css2 API requires
const STYLE_NAMES = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold', 800: 'ExtraBold', 900: 'Black' };
const FAILURE_COOLDOWN = 30000;

export function createFonts(cacheDir, { now = Date.now } = {}) {
  let metadata = null, metadataPromise = null, metadataFailure = null;
  const cssCache = new Map(), cssFailures = new Map();
  let localFamilies = null;

  async function google({ strict = false } = {}) {
    if (metadata) return metadata;
    if (metadataFailure && now() < metadataFailure.retryAt) {
      if (strict) throw metadataFailure.error;
      return new Map();
    }
    metadataPromise ||= (async () => {
      const file = path.join(cacheDir, 'google-fonts.json');
      let json;
      try {
        const stat = await fs.stat(file);
        if (Date.now() - stat.mtimeMs < 7 * 864e5) json = JSON.parse(await fs.readFile(file, 'utf8'));
      } catch {}
      if (!Array.isArray(json?.familyMetadataList)) {
        const response = await fetch('https://fonts.google.com/metadata/fonts', { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error('Google font discovery failed');
        const text = await response.text();
        json = JSON.parse(text.replace(/^\)\]\}'\s*/, ''));
        if (!Array.isArray(json.familyMetadataList)) throw Error('Google font discovery failed');
        json = { familyMetadataList: json.familyMetadataList.map(f => ({ family: f.family, category: f.category, fonts: Array.isArray(f.fonts) ? f.fonts : Object.keys(f.fonts), axes: f.axes })) };
        // An unwritable cache should not discard successfully fetched fonts.
        await fs.mkdir(cacheDir, { recursive: true }).then(() => fs.writeFile(file, JSON.stringify(json))).catch(() => {});
      }
      metadata = new Map(json.familyMetadataList.map(f => [f.family.toLowerCase(), { ...f, fonts: Array.isArray(f.fonts) ? f.fonts : Object.keys(f.fonts) }]));
      metadataFailure = null;
      return metadata;
    })().catch(error => {
      metadataFailure = { error, retryAt: now() + FAILURE_COOLDOWN };
      metadataPromise = null;
      throw error;
    });
    try { return await metadataPromise; }
    catch (error) {
      if (strict) throw error;
      return new Map(); // Local callers can work offline; retry discovery after a short cooldown.
    }
  }

  async function local() {
    if (localFamilies) return localFamilies;
    localFamilies = new Map();
    if (process.platform === 'win32') return localFamilies; // fontconfig is optional; web and generic fonts still work
    try {
      const { stdout } = await run('fc-list', [':', 'family', 'style', 'weight', 'postscriptname'], { maxBuffer: 32e6 });
      for (const line of stdout.split('\n')) {
        const m = line.match(/^([^:]+):style=([^:,]+)[^:]*:weight=([\d.]+)(?::postscriptname=(\S+))?/);
        if (!m) continue;
        for (const family of m[1].split(',')) {
          const key = family.trim().toLowerCase();
          if (key.startsWith('.')) continue;
          if (!localFamilies.has(key)) localFamilies.set(key, { family: family.trim(), styles: new Map(), faces: new Map() });
          const italic = /italic|oblique/i.test(m[2]);
          const weight = fcWeight(+m[3]);
          const k = `${weight}${italic ? 'i' : ''}`;
          const narrow = /condensed|narrow|compressed|extended|wide/i.test(m[2]);
          const f = localFamilies.get(key);
          // One face per weight and style; a normal-width face wins over a condensed or wide one.
          if (!f.faces.has(k) || (f.faces.get(k).narrow && !narrow)) { f.faces.set(k, { weight, italic, postscript: m[4], narrow }); f.styles.set(k, m[2].trim()); }
        }
      }
    } catch {} // fontconfig not installed: availability falls back to "unknown"
    return localFamilies;
  }

  function cssUrl(meta) {
    const hasItalic = meta.fonts.some(f => f.endsWith('i'));
    const axes = (meta.axes || []).filter(a => REGISTERED_AXES.includes(a.tag)).sort((a, b) => a.tag.localeCompare(b.tag));
    const family = encodeURIComponent(meta.family).replace(/%20/g, '+');
    if (axes.length) {
      const tags = [...(hasItalic ? ['ital'] : []), ...axes.map(a => a.tag)];
      const range = axes.map(a => `${a.min}..${a.max}`).join(',');
      const tuples = hasItalic ? [`0,${range}`, `1,${range}`] : [range];
      return `https://fonts.googleapis.com/css2?family=${family}:${tags.join(',')}@${tuples.join(';')}&display=block`;
    }
    const styles = meta.fonts.map(f => ({ italic: f.endsWith('i') ? 1 : 0, weight: parseInt(f) })).sort((a, b) => a.italic - b.italic || a.weight - b.weight);
    return `https://fonts.googleapis.com/css2?family=${family}:ital,wght@${styles.map(s => `${s.italic},${s.weight}`).join(';')}&display=block`;
  }

  // @font-face CSS for every web font among `families`; installed fonts need none.
  // Strict preview callers must distinguish a failed download from a valid fallback.
  async function css(families, { strict = false } = {}) {
    const names = new Set([...families].map(f => String(f).trim()).filter(f => f && !isGenericFamily(f)));
    if (!names.size) return '';
    const meta = await google({ strict });
    const parts = [];
    for (const name of names) {
      const entry = meta.get(name.toLowerCase());
      if (!entry) continue;
      const failure = cssFailures.get(entry.family);
      if (failure && now() < failure.retryAt) {
        if (strict) throw failure.error;
        continue;
      }
      if (!cssCache.has(entry.family)) {
        cssCache.set(entry.family, (async () => {
          const file = path.join(cacheDir, 'css', entry.family.replace(/\W+/g, '_') + '.css');
          try {
            const cached = await fs.readFile(file, 'utf8');
            if (/@font-face\b/i.test(cached)) { cssFailures.delete(entry.family); return cached; }
          } catch {}
          const res = await fetch(cssUrl(entry), { headers: { 'User-Agent': CHROME_UA }, signal: AbortSignal.timeout(15000) });
          if (!res.ok) throw Error('Google font CSS could not be loaded');
          const text = await res.text();
          if (!text.trim()) throw Error('Google font CSS was empty');
          if (!/@font-face\b/i.test(text)) throw Error('Google font CSS was invalid');
          await fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.writeFile(file, text)).catch(() => {});
          cssFailures.delete(entry.family);
          return text;
        })().catch(error => {
          cssFailures.set(entry.family, { error, retryAt: now() + FAILURE_COOLDOWN });
          cssCache.delete(entry.family);
          throw error;
        }));
      }
      try { parts.push(await cssCache.get(entry.family)); }
      catch (error) { if (strict) throw error; }
    }
    return parts.join('\n');
  }

  // The shape get_font_family_info returns.
  const SYSTEM_FACES = process.platform === 'darwin' ? { 'system-ui': 'SF Pro', 'ui-sans-serif': 'SF Pro', '-apple-system': 'SF Pro', 'ui-serif': 'New York', 'ui-monospace': 'SF Mono' } : {};
  async function info(names) {
    const [meta, installed] = await Promise.all([google(), local()]);
    const fontsPerFamily = {}, generic = [];
    for (const name of names) {
      const key = name.trim().toLowerCase();
      // The system UI families are real fonts on this Mac (SF Pro, New York, SF Mono: variable, 100–900).
      // Other generic families (sans-serif, serif…) look different on every machine and are reported as unavailable.
      if (SYSTEM_FACES[key]) {
        fontsPerFamily[name] = [false, true].flatMap(italic => [100, 200, 300, 400, 500, 600, 700, 800, 900].map(weight => ({ style: italic ? (weight === 400 ? 'Italic' : `${STYLE_NAMES[weight]} Italic`) : STYLE_NAMES[weight], weight, isItalic: italic, source: `System (${SYSTEM_FACES[key]})` })));
        continue;
      }
      if (isGenericFamily(key)) { fontsPerFamily[name] = []; generic.push(name); continue; }
      const g = meta.get(key);
      if (g) {
        const axes = Object.fromEntries((g.axes || []).map(a => [a.tag, { tag: a.tag, min: a.min, max: a.max }]));
        fontsPerFamily[name] = g.fonts.map(f => {
          const weight = parseInt(f), italic = f.endsWith('i');
          const style = italic ? (weight === 400 ? 'Italic' : `${STYLE_NAMES[weight]} Italic`) : STYLE_NAMES[weight];
          return { style, weight, isItalic: italic, source: 'Google Fonts', ...(g.axes?.length ? { axes, coordinates: { wght: weight, ...(axes.opsz ? { opsz: -1 } : {}) } } : {}) };
        });
        continue;
      }
      const l = installed.get(key);
      if (l) {
        fontsPerFamily[name] = [...l.styles.entries()].map(([k, style]) => ({ style, weight: parseInt(k), isItalic: k.endsWith('i'), source: 'Installed' })).sort((a, b) => a.isItalic - b.isItalic || a.weight - b.weight);
        continue;
      }
      fontsPerFamily[name] = [];
    }
    const missing = Object.entries(fontsPerFamily).filter(([, v]) => !v.length).map(([k]) => k);
    return { fontsPerFamily, generic, ...(missing.length ? { notFound: missing, note: 'Not installed and not on Google Fonts. Text will fall back to system-ui.' } : {}) };
  }

  async function list(query = '', limit = 50) {
    const [meta, installed] = await Promise.all([google(), local()]);
    const q = query.toLowerCase();
    const names = new Set();
    for (const f of installed.values()) if (f.family.toLowerCase().includes(q)) names.add(f.family);
    for (const f of meta.values()) if (f.family.toLowerCase().includes(q)) names.add(f.family);
    return [...names].sort((a, b) => (a.toLowerCase().startsWith(q) ? 0 : 1) - (b.toLowerCase().startsWith(q) ? 0 : 1) || a.localeCompare(b)).slice(0, limit);
  }

  // The font a text layer will actually use, as stored: the first available family in the stack (Google
  // Fonts first, then fonts installed here, with the face's PostScript name in front), then
  // "system-ui, sans-serif". Weights snap to the nearest available face; a variable font keeps an
  // in-between weight with a matching "wght" variation. With no available family, generic families
  // become full fallback stacks.
  const resolved = new Map();
  async function resolve(stack, weight = '400', italic = false) {
    const key = `${stack}|${weight}|${italic}`;
    if (resolved.has(key)) return resolved.get(key);
    const [meta, installed] = await Promise.all([google(), local()]);
    const w = Number(weight) || 400;
    const nearest = weights => weights.reduce((best, x) => Math.abs(x - w) < Math.abs(best - w) || (Math.abs(x - w) === Math.abs(best - w) && x > best) ? x : best, weights[0]);
    const families = String(stack).split(',').map(f => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    let out = null, generic = null;
    for (const family of families) {
      const k = family.toLowerCase();
      // A generic family (or the system font's alias) ends the search: the text uses it.
      if (isGenericFamily(k) || k === '-apple-system' || k === 'blinkmacsystemfont') { generic = k; break; }
      const g = meta.get(k);
      if (g) {
        const variable = (g.axes || []).some(a => a.tag === 'wght');
        const faces = g.fonts.filter(f => f.endsWith('i') === italic).map(f => parseInt(f));
        const fw = variable || !faces.length ? w : nearest(faces);
        out = { fontFamily: `"${g.family}", system-ui, sans-serif`, fontWeight: String(fw), ...(variable && fw % 100 ? { fontVariationSettings: `"wght" ${fw}` } : {}) };
        break;
      }
      const l = installed.get(k);
      if (l?.faces?.size) {
        const faces = [...l.faces.values()].filter(f => f.italic === italic);
        const list = faces.length ? faces : [...l.faces.values()];
        const fw = nearest(list.map(f => f.weight));
        const face = list.find(f => f.weight === fw);
        out = { fontFamily: `${face.postscript && face.postscript !== l.family ? `"${face.postscript}", ` : ''}"${l.family}", system-ui, sans-serif`, fontWeight: String(fw) };
        break;
      }
    }
    if (!out) {
      const fontFamily = /^(ui-)?serif$/.test(generic || '') ? 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif'
        : /^(ui-)?monospace$/.test(generic || '') ? 'ui-monospace, "SFMono-Regular", "SF Mono", "Menlo", "Consolas", "Liberation Mono", monospace'
        : 'system-ui, sans-serif';
      out = { fontFamily, fontWeight: String(Math.min(900, Math.max(100, Math.round(w / 100) * 100))) };
    }
    // A temporary discovery failure may have selected a fallback before a Google font.
    // Let the same stack resolve again once discovery can be retried.
    if (meta === metadata) resolved.set(key, out);
    return out;
  }

  return { css, info, list, google, resolve };
}

// fontconfig weights (0–210) → CSS weights.
function fcWeight(w) {
  const table = [[0, 100], [40, 200], [50, 300], [80, 400], [100, 500], [180, 600], [200, 700], [205, 800], [210, 900]];
  let best = 400, dist = Infinity;
  for (const [fc, css] of table) if (Math.abs(fc - w) < dist) { dist = Math.abs(fc - w); best = css; }
  return best;
}
