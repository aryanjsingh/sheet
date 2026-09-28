// Image assets, stored per file and served at: <origin>/file-assets/<fileId>/<hash>.<ext>.
// Local paths (sheet-asset://) and embedded data: URLs in written HTML are moved here,
// so documents and JSX exports stay small and every "file-assets" URL points at a real file.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif' };
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/avif': 'avif' };
const MAX = 10_000_000;

export function createAssets(dir, origin) {
  async function save(fileId, bytes, mime) {
    const ext = EXT[mime];
    if (!ext) throw Error(`Unsupported image type ${mime}`);
    if (bytes.length > MAX) throw Error('Images must be under 10 MB');
    const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}.${ext}`;
    const folder = path.join(dir, fileId.replace(/[^\w-]/g, ''));
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name), bytes, { flag: 'w' });
    return `${origin}/file-assets/${fileId}/${name}`;
  }

  async function read(fileId, name) {
    if (!/^[\w-]+$/.test(fileId) || !/^[a-f0-9]{24}\.(png|jpg|gif|webp|svg|avif)$/.test(name)) return null;
    const bytes = await fs.readFile(path.join(dir, fileId, name)).catch(() => null);
    return bytes && { bytes, type: MIME[path.extname(name).slice(1)] };
  }

  // Rewrite local-path and data: image references in src="…" and url(…) to hosted asset URLs.
  // Returns the rewritten HTML and, for naming layers, hosted URL → source file name.
  async function externalize(fileId, html) {
    const names = {};
    const nameOf = src => decodeURIComponent(src.split(/[?#]/)[0].split('/').filter(Boolean).pop() || '');
    const local = [...new Set([...html.matchAll(/sheet-asset:\/\/([^"')\s]+)/g)].map(m => m[0]))];
    for (const ref of local) {
      const file = decodeURIComponent(ref.replace(/^sheet-asset:\/\//, ''));
      const mime = MIME[path.extname(file).slice(1).toLowerCase()];
      if (!path.isAbsolute(file) || !mime) throw Error(`${ref}: use an absolute path to a png, jpg, gif, webp, avif or svg file`);
      const bytes = await fs.readFile(file).catch(() => { throw Error(`${ref}: file not found`); });
      const hosted = await save(fileId, bytes, mime);
      names[hosted] = nameOf(file);
      html = html.split(ref).join(hosted);
    }
    // Remote images are copied in too; if one can't be fetched the URL is left as is.
    const remote = [...new Set([...html.matchAll(/(?:src\s*=\s*["']|url\(\s*["']?)(https?:\/\/[^"')\s]+)/g)].map(m => m[1]))].filter(u => !u.startsWith(`${origin}/file-assets/`));
    await Promise.all(remote.map(async url => {
      const hosted = await download(fileId, url.replace(/&amp;/g, '&')).catch(() => null);
      if (hosted) { names[hosted] = nameOf(url); html = html.split(url).join(hosted); }
    }));
    const embedded = /(src\s*=\s*["']|url\(\s*["']?)data:(image\/(?:png|jpeg|gif|webp|avif|svg\+xml));base64,([A-Za-z0-9+/=\s]+)/g;
    const found = [...html.matchAll(embedded)];
    for (const [whole, lead, mime, data] of found) {
      html = html.split(whole).join(`${lead}${await save(fileId, Buffer.from(data.replace(/\s+/g, ''), 'base64'), mime)}`);
    }
    return { html, names };
  }

  async function download(fileId, url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
    if (!res.ok) throw Error(`HTTP ${res.status}`);
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!EXT[mime]) throw Error(`not an image: ${mime}`);
    if (+res.headers.get('content-length') > MAX) throw Error('too large');
    const bytes = Buffer.from(await res.arrayBuffer());
    return save(fileId, bytes, mime);
  }

  return { save, read, externalize };
}
