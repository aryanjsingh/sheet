// Published presentations contain only normalized raster snapshots and display names.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { deflate, inflate } from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { validId } from './protocol.mjs';

const zip = promisify(deflate), unzip = promisify(inflate);
const MiB = 1024 * 1024;
export const PRESENTATION_LIMITS = Object.freeze({ screens: 100, imageBytes: 4 * MiB, totalBytes: 24 * MiB, requestBytes: 34 * MiB, edge: 8192, pixels: 16_000_000, snapshots: 50 });
const idPattern = /^[A-Za-z0-9_-]{43}$/;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const assetsDir = fileURLToPath(new URL('./public/', import.meta.url));
const publicHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const fail = (code, message, status = 400) => Object.assign(Error(message), { code, status });
const json = (res, status, body) => {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...publicHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length }); res.end(bytes);
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
const dimensions = (w, h) => Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= PRESENTATION_LIMITS.edge && h <= PRESENTATION_LIMITS.edge && w * h <= PRESENTATION_LIMITS.pixels;
const summary = item => ({ id: item.id, title: item.title, createdAt: item.createdAt, expiresAt: item.expiresAt, screenCount: item.screens.length, sourceRevision: item.sourceRevision });

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc = bytes => {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length); result.write(type, 4, 4, 'ascii'); data.copy(result, 8);
  result.writeUInt32BE(crc(result.subarray(4, -4)), result.length - 4); return result;
};

// Re-encode only actual scanlines: no EXIF, text, APNG frames, or trailing payload survives.
export async function normalizePresentationPng(value, width, height) {
  const invalid = () => fail('invalid_png', 'Each screen must be a valid, non-interlaced 8-bit PNG.');
  if (typeof value !== 'string' || value.length > Math.ceil(PRESENTATION_LIMITS.imageBytes / 3) * 4) throw fail('image_too_large', 'A screen exceeds the 4 MiB limit.', 413);
  const padding = value.indexOf('=');
  if (!value.length || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value) || (padding !== -1 && (padding < value.length - 2 || !/^={1,2}$/.test(value.slice(padding))))) throw invalid();
  const input = Buffer.from(value, 'base64');
  if (input.length > PRESENTATION_LIMITS.imageBytes) throw fail('image_too_large', 'A screen exceeds the 4 MiB limit.', 413);
  if (input.toString('base64') !== value || input.length < 45 || !input.subarray(0, 8).equals(pngSignature)) throw invalid();
  let offset = 8, header = null, ended = false, dataEnded = false;
  const compressed = [];
  while (offset < input.length) {
    if (offset + 12 > input.length) throw invalid();
    const size = input.readUInt32BE(offset), end = offset + size + 12;
    if (end > input.length) throw invalid();
    const type = input.toString('ascii', offset + 4, offset + 8), data = input.subarray(offset + 8, end - 4);
    if (!/^[A-Za-z]{4}$/.test(type) || crc(input.subarray(offset + 4, end - 4)) !== input.readUInt32BE(end - 4)) throw invalid();
    if (!header && type !== 'IHDR') throw invalid();
    if (type === 'IHDR') {
      if (header || size !== 13) throw invalid();
      header = Buffer.from(data);
      if (header.readUInt32BE(0) !== width || header.readUInt32BE(4) !== height || !dimensions(width, height)) throw fail('invalid_dimensions', 'Screen dimensions do not match its PNG or exceed the limit.');
      if (header[8] !== 8 || ![0, 2, 4, 6].includes(header[9]) || header[10] || header[11] || header[12]) throw invalid();
    } else if (type === 'IDAT') {
      if (dataEnded) throw invalid();
      compressed.push(data);
    } else if (type === 'IEND') {
      if (size || !compressed.length || end !== input.length) throw invalid();
      ended = true;
    } else {
      if (compressed.length) dataEnded = true;
      if (type[0] === type[0].toUpperCase() || ['acTL', 'fcTL', 'fdAT', 'tRNS'].includes(type)) throw invalid();
    }
    offset = end;
  }
  if (!header || !ended) throw invalid();
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[header[9]], stride = width * channels + 1;
  let pixels;
  try { pixels = await unzip(Buffer.concat(compressed), { maxOutputLength: stride * height }); } catch { throw invalid(); }
  if (pixels.length !== stride * height) throw invalid();
  for (let row = 0; row < height; row++) if (pixels[row * stride] > 4) throw invalid();
  const normalized = Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', await zip(pixels, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
  if (normalized.length > PRESENTATION_LIMITS.imageBytes) throw fail('image_too_large', 'A screen exceeds the 4 MiB limit.', 413);
  return { bytes: normalized, inputBytes: input.length };
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw fail('invalid_content_type', 'Use application/json.', 415);
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw fail('invalid_content_encoding', 'Compressed request bodies are not supported.', 415);
  if (Number(req.headers['content-length']) > PRESENTATION_LIMITS.requestBytes) throw fail('request_too_large', 'The presentation upload exceeds 34 MiB.', 413);
  return new Promise((resolve, reject) => {
    let length = 0, settled = false; const parts = [];
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); req.removeListener('data', onData); req.removeListener('end', onEnd); req.removeListener('aborted', onAborted); if (error) { req.resume(); reject(error); } else resolve(value); };
    const onData = bytes => { length += bytes.length; if (length > PRESENTATION_LIMITS.requestBytes) finish(fail('request_too_large', 'The presentation upload exceeds 34 MiB.', 413)); else parts.push(bytes); };
    const onEnd = () => { try { finish(null, JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { finish(fail('invalid_json', 'The presentation request is not valid JSON.')); } };
    const onAborted = () => finish(fail('upload_interrupted', 'The upload was interrupted.'));
    const timer = setTimeout(() => finish(fail('upload_timeout', 'The upload took too long.', 408)), 30_000);
    // Keep an error listener after an aborted body: Node can emit its socket error next.
    req.on('data', onData); req.on('end', onEnd); req.on('aborted', onAborted); req.on('error', onAborted);
  });
}

export async function createPresentationRoutes({ dataDir, authorized, logger = () => {}, now = Date.now }) {
  const directory = path.resolve(dataDir, 'presentations');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const items = new Map();
  let publishing = false;
  const remove = async id => { items.delete(id); await fs.rm(path.join(directory, id), { recursive: true, force: true }); };
  const prune = async () => { for (const item of items.values()) if (item.expiresAt && Date.parse(item.expiresAt) <= now()) await remove(item.id); };
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.pending-')) { await fs.rm(path.join(directory, entry.name), { recursive: true, force: true }); continue; }
    if (!entry.isDirectory() || !idPattern.test(entry.name)) continue;
    try {
      const item = JSON.parse(await fs.readFile(path.join(directory, entry.name, 'private.json'), 'utf8'));
      if (item.version !== 1 || item.id !== entry.name || !validId(item.sourceFileId) || !label(item.title) || !Number.isSafeInteger(item.sourceRevision) || item.sourceRevision < 0 || !Number.isFinite(Date.parse(item.createdAt)) || (item.expiresAt !== null && !Number.isFinite(Date.parse(item.expiresAt))) || !Array.isArray(item.screens) || !item.screens.length || item.screens.length > PRESENTATION_LIMITS.screens || !item.screens.every(screen => label(screen.name) && dimensions(screen.width, screen.height))) throw Error('Invalid stored snapshot');
      items.set(item.id, item);
    } catch { logger('presentation snapshot ignored: invalid stored manifest'); }
  }
  await prune();
  const available = async id => { const item = items.get(id); if (!item) return null; if (item.expiresAt && Date.parse(item.expiresAt) <= now()) { await remove(id); return null; } return item; };
  const stillAvailable = item => items.get(item.id) === item && (!item.expiresAt || Date.parse(item.expiresAt) > now());
  const sendAsset = async (res, name, type) => {
    const bytes = await fs.readFile(path.join(assetsDir, name));
    res.writeHead(200, { ...publicHeaders, 'Content-Type': type, 'Content-Length': bytes.length }); res.end(bytes);
  };
  return async function presentations(req, res) {
    const rawPath = String(req.url).split('?')[0];
    if (!(/^\/presentations(?:\/|$)/.test(rawPath) || /^\/p(?:\/|$)/.test(rawPath) || rawPath.startsWith('/presentation-assets/'))) return false;
    try {
      const url = new URL(req.url, 'http://cloud');
      if (rawPath.includes('%') || rawPath !== url.pathname || rawPath.includes('\\')) throw fail('not_found', 'This presentation is unavailable.', 404);
      if (rawPath.startsWith('/presentation-assets/')) {
        if (req.method !== 'GET') throw fail('not_found', 'Not found.', 404);
        const asset = { '/presentation-assets/viewer.css': ['presentation-viewer.css', 'text/css; charset=utf-8'], '/presentation-assets/viewer.mjs': ['presentation-viewer.mjs', 'text/javascript; charset=utf-8'] }[rawPath];
        if (!asset) throw fail('not_found', 'Not found.', 404);
        await sendAsset(res, ...asset); return true;
      }
      if (rawPath.startsWith('/p/')) {
        if (req.method !== 'GET') throw fail('not_found', 'This presentation is unavailable.', 404);
        const route = /^\/p\/([A-Za-z0-9_-]{43})(?:\/(manifest|screens\/(0|[1-9]\d{0,2})\.png))?$/.exec(rawPath);
        if (!route) throw fail('not_found', 'This presentation is unavailable.', 404);
        const item = await available(route[1]);
        // The shell also explains missing/revoked/expired links without disclosing which occurred.
        if (!route[2]) { await sendAsset(res, 'presentation-viewer.html', 'text/html; charset=utf-8'); return true; }
        if (!item) throw fail('not_found', 'This presentation is unavailable.', 404);
        if (route[2] === 'manifest') {
          json(res, 200, { title: item.title, screens: item.screens.map((screen, index) => ({ name: screen.name, width: screen.width, height: screen.height, image: `/p/${item.id}/screens/${index}.png` })) }); return true;
        }
        const index = Number(route[3]);
        if (index >= item.screens.length) throw fail('not_found', 'This presentation is unavailable.', 404);
        const bytes = await fs.readFile(path.join(directory, item.id, `${index}.png`));
        if (!stillAvailable(item)) throw fail('not_found', 'This presentation is unavailable.', 404);
        res.writeHead(200, { ...publicHeaders, 'Content-Type': 'image/png', 'Content-Length': bytes.length }); res.end(bytes); return true;
      }
      if (!(await authorized(req))) throw fail('unauthorized', 'Team authorization is required.', 401);
      if (rawPath === '/presentations/capabilities' && req.method === 'GET') { json(res, 200, { version: 1 }); return true; }
      if (rawPath === '/presentations' && req.method === 'GET') {
        const fileId = url.searchParams.get('fileId');
        if (!validId(fileId)) throw fail('invalid_file', 'A valid fileId is required.');
        await prune();
        json(res, 200, { presentations: [...items.values()].filter(item => item.sourceFileId === fileId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(summary) }); return true;
      }
      if (rawPath === '/presentations' && req.method === 'POST') {
        if (publishing) throw fail('publish_busy', 'Another presentation is being published. Try again shortly.', 409);
        publishing = true;
        let pending;
        try {
          await prune();
          if (items.size >= PRESENTATION_LIMITS.snapshots) throw fail('snapshot_limit', 'Revoke an existing presentation before publishing another.', 409);
          const input = await readJson(req);
          if (!object(input) || !validId(input.sourceFileId) || !Number.isSafeInteger(input.sourceRevision) || input.sourceRevision < 0 || !label(input.title) || ![0, 7, 30].includes(input.expiresInDays) || !Array.isArray(input.screens) || !input.screens.length || input.screens.length > PRESENTATION_LIMITS.screens) throw fail('invalid_presentation', 'Use a title, file revision, and between 1 and 100 screens.');
          const images = []; let total = 0, normalizedTotal = 0;
          for (const screen of input.screens) {
            if (!object(screen) || !label(screen.name) || !dimensions(screen.width, screen.height)) throw fail('invalid_screen', 'Each screen needs a name and valid dimensions.');
            const image = await normalizePresentationPng(screen.pngBase64, screen.width, screen.height);
            total += image.inputBytes; normalizedTotal += image.bytes.length;
            if (Math.max(total, normalizedTotal) > PRESENTATION_LIMITS.totalBytes) throw fail('presentation_too_large', 'Screen images exceed the 24 MiB total limit.', 413);
            images.push(image.bytes);
          }
          const timestamp = now(), id = randomBytes(32).toString('base64url');
          const item = { version: 1, id, sourceFileId: input.sourceFileId, sourceRevision: input.sourceRevision, title: input.title.trim(), createdAt: new Date(timestamp).toISOString(), expiresAt: input.expiresInDays ? new Date(timestamp + input.expiresInDays * 86400000).toISOString() : null, screens: input.screens.map(screen => ({ name: screen.name.trim(), width: screen.width, height: screen.height })) };
          pending = path.join(directory, `.pending-${randomBytes(16).toString('hex')}`);
          await fs.mkdir(pending, { mode: 0o700 });
          for (const [index, image] of images.entries()) await fs.writeFile(path.join(pending, `${index}.png`), image, { mode: 0o600 });
          await fs.writeFile(path.join(pending, 'private.json'), JSON.stringify(item), { mode: 0o600 });
          await fs.rename(pending, path.join(directory, id)); pending = null;
          items.set(id, item); json(res, 201, summary(item)); return true;
        } finally { if (pending) await fs.rm(pending, { recursive: true, force: true }).catch(() => {}); publishing = false; }
      }
      const deletion = /^\/presentations\/([A-Za-z0-9_-]{43})$/.exec(rawPath);
      if (deletion && req.method === 'DELETE') { await remove(deletion[1]); json(res, 200, { ok: true }); return true; }
      throw fail('not_found', 'Not found.', 404);
    } catch (error) {
      const known = Number.isInteger(error.status), status = known ? error.status : error.code === 'ENOENT' ? 404 : 500;
      if (!known && status !== 404) logger('presentation request failed');
      if (!res.headersSent) json(res, status, { error: known ? error.message : status === 404 ? 'This presentation is unavailable.' : 'The presentation request could not be completed.', code: known ? error.code : status === 404 ? 'not_found' : 'presentation_failed' });
      else res.end();
      return true;
    }
  };
}
