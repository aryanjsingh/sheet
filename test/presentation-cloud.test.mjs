import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { startCloud } from '../cloud/server.mjs';
import { createPresentationRoutes, PRESENTATION_LIMITS } from '../cloud/presentations.mjs';

const key = 'presentation-test-team-key-'.repeat(3);
const auth = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const png = (width = 2, height = 3, color = [24, 160, 220, 255]) => {
  const image = new PNG({ width, height });
  for (let offset = 0; offset < image.data.length; offset += 4) image.data.set(color, offset);
  return PNG.sync.write(image).toString('base64');
};
const payload = () => ({ sourceFileId: 'private-file', sourceRevision: 42, title: 'Guest Genius flow', expiresInDays: 7, screens: [{ name: 'Home', width: 2, height: 3, pngBase64: png() }, { name: 'Tasks', width: 3, height: 2, pngBase64: png(3, 2) }] });
const pngChunk = (type, data) => {
  const content = Buffer.concat([Buffer.from(type), data]); let crc = 0xffffffff;
  for (const byte of content) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
  const result = Buffer.alloc(data.length + 12); result.writeUInt32BE(data.length); content.copy(result, 4); result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4); return result;
};
async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-presentations-'));
  let cloud = await startCloud({ port: 0, dataDir: directory, key, logger: () => {} });
  t.after(async () => { await cloud.stop(); await fs.rm(directory, { recursive: true, force: true }); });
  return {
    directory,
    get base() { return `http://127.0.0.1:${cloud.port}`; },
    async restart() { await cloud.stop(); cloud = await startCloud({ port: 0, dataDir: directory, key, logger: () => {} }); },
    async request(route, { method = 'GET', body, headers = auth } = {}) { return fetch(this.base + route, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }); },
    async publish(input = payload()) { const response = await this.request('/presentations', { method: 'POST', body: input }); assert.equal(response.status, 201, await response.clone().text()); return response.json(); },
  };
}
const rawRequest = (base, route, headers = {}) => new Promise((resolve, reject) => {
  const request = http.request(base, { path: route, headers }, response => { const parts = []; response.on('data', chunk => parts.push(chunk)); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) })); });
  request.on('error', reject); request.end();
});
const safeHeaders = response => {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('x-robots-tag'), /noindex/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.doesNotMatch(response.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);
};

test('cloud presentations require team authorization and expose no team data publicly', async t => {
  const server = await setup(t);
  for (const [route, method] of [['/presentations/capabilities', 'GET'], ['/presentations?fileId=private-file', 'GET'], ['/presentations', 'POST'], [`/presentations/${'a'.repeat(43)}`, 'DELETE']]) {
    for (const headers of [{}, { Authorization: 'Bearer wrong' }]) {
      const response = await server.request(route, { method, headers });
      assert.equal(response.status, 401); assert.equal((await response.json()).code, 'unauthorized'); safeHeaders(response);
    }
  }
  assert.deepEqual(await server.request('/presentations/capabilities').then(r => r.json()), { version: 1 });
  assert.equal((await server.request('/presentations?fileId=../escape')).status, 400);
  const item = await server.publish();
  assert.match(item.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(item.screenCount, 2); assert.equal(item.sourceRevision, 42);
  assert.equal(Date.parse(item.expiresAt) - Date.parse(item.createdAt), 7 * 86400000);
  const publicResponse = await server.request(`/p/${item.id}/manifest`, { headers: {} }); safeHeaders(publicResponse);
  const manifest = await publicResponse.json();
  assert.deepEqual(Object.keys(manifest).sort(), ['screens', 'title']);
  assert.deepEqual(manifest.screens[0], { name: 'Home', width: 2, height: 3, image: `/p/${item.id}/screens/0.png` });
  assert.doesNotMatch(JSON.stringify(manifest), /private-file|sourceRevision|team|token|createdAt|expiresAt/);
  const image = await server.request(manifest.screens[0].image, { headers: {} }); safeHeaders(image);
  assert.equal(image.headers.get('content-type'), 'image/png');
  const decoded = PNG.sync.read(Buffer.from(await image.arrayBuffer()));
  assert.equal(decoded.width, 2); assert.equal(decoded.height, 3); assert.deepEqual([...decoded.data.subarray(0, 4)], [24, 160, 220, 255]);
  const shell = await server.request(`/p/${item.id}`, { headers: {} }); safeHeaders(shell);
  const html = await shell.text();
  assert.match(html, /presentation-assets\/viewer.mjs/); assert.doesNotMatch(html, /private-file|Guest Genius flow|http[s]?:\/\//);
  for (const asset of ['/presentation-assets/viewer.css', '/presentation-assets/viewer.mjs']) {
    const response = await server.request(asset, { headers: {} }); assert.equal(response.status, 200); safeHeaders(response);
  }
});

test('published snapshots remain immutable across edits, persist across restart, and revoke every public asset', async t => {
  const server = await setup(t), first = await server.publish();
  const imagePath = `/p/${first.id}/screens/0.png`, before = await server.request(imagePath, { headers: {} }).then(r => r.arrayBuffer());
  const update = payload(); update.sourceRevision = 43; update.title = 'Edited'; update.screens[0].name = 'Changed'; update.screens[0].pngBase64 = png(2, 3, [0, 0, 0, 255]);
  const second = await server.publish(update); assert.notEqual(first.id, second.id);
  assert.deepEqual(Buffer.from(await server.request(imagePath, { headers: {} }).then(r => r.arrayBuffer())), Buffer.from(before));
  assert.equal((await server.request(`/p/${first.id}/manifest`, { headers: {} }).then(r => r.json())).screens[0].name, 'Home');
  await server.restart();
  const listed = await server.request('/presentations?fileId=private-file').then(r => r.json());
  assert.equal(listed.presentations.length, 2); assert.equal(listed.presentations[0].sourceRevision, 43);
  assert.deepEqual(await server.request('/presentations?fileId=other-file').then(r => r.json()), { presentations: [] });
  assert.equal((await server.request(imagePath, { headers: {} })).status, 200);
  assert.deepEqual(await server.request(`/presentations/${first.id}`, { method: 'DELETE' }).then(r => r.json()), { ok: true });
  assert.equal((await server.request(imagePath, { headers: {} })).status, 404);
  assert.equal((await server.request(`/p/${first.id}/manifest`, { headers: {} })).status, 404);
  assert.equal((await server.request(`/p/${second.id}/manifest`, { headers: {} })).status, 200);
  await assert.rejects(fs.stat(path.join(server.directory, 'presentations', first.id)), { code: 'ENOENT' });
  await server.restart();
  assert.equal((await server.request(imagePath, { headers: {} })).status, 404);
});

test('public paths reject traversal, unsupported routes and source manifests', async t => {
  const server = await setup(t), item = await server.publish();
  const routes = [`/p/${item.id}/private.json`, `/p/${item.id}/screens/../private.json`, `/p/${item.id}/screens/%2e%2e/private.json`, `/p/${item.id}/screens/%30.png`, `/p/${item.id}/screens/00.png`, `/p/${item.id}/screens/2.png`, `/p/${item.id}/screens/-1.png`, `/p/${item.id}/manifest/`, `/p/${item.id}%2fmanifest`, '/presentation-assets/../server.mjs', '/presentation-assets/%2e%2e/server.mjs', `/p/${item.id}/screens/0.png/extra`];
  for (const route of routes) { const response = await rawRequest(server.base, route); assert.equal(response.status, 404, route); assert.doesNotMatch(response.body.toString(), /private-file|sourceRevision|Bearer/); }
  assert.equal((await server.request(`/p/${item.id}/manifest`, { method: 'POST', headers: {} })).status, 404);
});

test('upload validation rejects malformed PNGs, incorrect dimensions, injected fields and invalid sizes atomically', async t => {
  const server = await setup(t);
  const cases = [
    [input => { input.screens = []; }, 'invalid_presentation'],
    [input => { input.screens = Array.from({ length: 101 }, () => input.screens[0]); }, 'invalid_presentation'],
    [input => { input.sourceFileId = '../private'; }, 'invalid_presentation'],
    [input => { input.sourceRevision = -1; }, 'invalid_presentation'],
    [input => { input.expiresInDays = 1; }, 'invalid_presentation'],
    [input => { input.title = 'a'.repeat(161); }, 'invalid_presentation'],
    [input => { input.screens[0].name = 'x\nBad'; }, 'invalid_screen'],
    [input => { input.screens[0].width = 8193; }, 'invalid_screen'],
    [input => { input.screens[0].width = 8000; input.screens[0].height = 8000; }, 'invalid_screen'],
    [input => { input.screens[0].width = 3; }, 'invalid_dimensions'],
    [input => { input.screens[0].pngBase64 = '<svg onload="alert(1)"></svg>'; }, 'invalid_png'],
    [input => { input.screens[0].pngBase64 += '\n'; }, 'invalid_png'],
    [input => { input.screens[0].pngBase64 = 'AAAA'; }, 'invalid_png'],
    [input => { const bytes = Buffer.from(input.screens[0].pngBase64, 'base64'); bytes[35] ^= 255; input.screens[0].pngBase64 = bytes.toString('base64'); }, 'invalid_png'],
    [input => { input.screens[0].pngBase64 = Buffer.concat([Buffer.from(input.screens[0].pngBase64, 'base64'), Buffer.from('private token')]).toString('base64'); }, 'invalid_png'],
    [input => { input.screens[0].pngBase64 = 'A'.repeat(Math.ceil(PRESENTATION_LIMITS.imageBytes / 3) * 4 + 4); }, 'image_too_large'],
    [input => { input.screens[1].pngBase64 = 'bad'; }, 'invalid_png'],
  ];
  for (const [mutate, code] of cases) {
    const input = payload(); mutate(input);
    const response = await server.request('/presentations', { method: 'POST', body: input });
    assert.equal((await response.json()).code, code); assert.ok(response.status >= 400);
    assert.deepEqual(await fs.readdir(path.join(server.directory, 'presentations')), []);
  }
  assert.equal((await server.request('/presentations', { method: 'POST', body: '{' })).status, 400);
  assert.equal((await server.request('/presentations', { method: 'POST', body: payload(), headers: { ...auth, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await server.request('/presentations', { method: 'POST', body: payload(), headers: { ...auth, 'Content-Encoding': 'gzip' } })).status, 415);
});

test('display labels remain data and PNG metadata is removed before publication', async t => {
  const server = await setup(t), input = payload();
  input.title = '<img src=x onerror=alert(1)>'; input.screens[0].name = '</script><script>alert(1)</script>';
  const bytes = Buffer.from(input.screens[0].pngBase64, 'base64'), data = Buffer.from('private\0team-secret-token'), type = Buffer.from('tEXt');
  let value = 0xffffffff;
  for (const byte of Buffer.concat([type, data])) { value ^= byte; for (let k = 0; k < 8; k++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; }
  const metadata = Buffer.alloc(data.length + 12); metadata.writeUInt32BE(data.length); type.copy(metadata, 4); data.copy(metadata, 8); metadata.writeUInt32BE((value ^ 0xffffffff) >>> 0, metadata.length - 4);
  input.screens[0].pngBase64 = Buffer.concat([bytes.subarray(0, 33), metadata, bytes.subarray(33)]).toString('base64');
  const item = await server.publish(input), response = await server.request(`/p/${item.id}/manifest`, { headers: {} }), manifest = await response.json();
  assert.equal(manifest.title, input.title); assert.equal(manifest.screens[0].name, input.screens[0].name);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  const output = Buffer.from(await server.request(`/p/${item.id}/screens/0.png`, { headers: {} }).then(r => r.arrayBuffer()));
  assert.ok(!output.includes(Buffer.from('team-secret-token'))); assert.ok(!output.includes(Buffer.from('tEXt')));
  const script = await server.request('/presentation-assets/viewer.mjs', { headers: {} }).then(r => r.text());
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|eval\(/); assert.match(script, /name.textContent = screen.name/);
  assert.doesNotMatch(await server.request(`/p/${item.id}`, { headers: {} }).then(r => r.text()), /onerror=|alert\(1\)/);
});

test('PNG decompression bombs and invalid scanline filters are rejected within the decoded pixel bound', async t => {
  const server = await setup(t), sample = Buffer.from(png(), 'base64');
  const header = sample.subarray(0, 33), ending = pngChunk('IEND', Buffer.alloc(0));
  const invalidFilter = Buffer.alloc((2 * 4 + 1) * 3); invalidFilter[0] = 5;
  for (const decoded of [Buffer.alloc(1024 * 1024), invalidFilter]) {
    const input = payload();
    input.screens[0].pngBase64 = Buffer.concat([header, pngChunk('IDAT', deflateSync(decoded)), ending]).toString('base64');
    const response = await server.request('/presentations', { method: 'POST', body: input });
    assert.equal(response.status, 400); assert.equal((await response.json()).code, 'invalid_png');
  }
  assert.deepEqual(await fs.readdir(path.join(server.directory, 'presentations')), []);
});

test('expired presentations disappear on access and are deleted from storage', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-presentation-expiry-'));
  let timestamp = Date.now();
  const routes = await createPresentationRoutes({ dataDir: directory, authorized: () => true, now: () => timestamp });
  const server = http.createServer(async (req, res) => { if (!await routes(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); await fs.rm(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const item = await fetch(base + '/presentations', { method: 'POST', headers: auth, body: JSON.stringify(payload()) }).then(r => r.json());
  timestamp += 7 * 86400000;
  assert.equal((await fetch(`${base}/p/${item.id}/manifest`)).status, 404);
  assert.equal((await fetch(`${base}/p/${item.id}/screens/0.png`)).status, 404);
  assert.deepEqual(await fs.readdir(path.join(directory, 'presentations')), []);
});

test('publishing is bounded to one request and the active snapshot quota can be recovered by revoking', async t => {
  const server = await setup(t);
  let responseDone;
  const done = new Promise(resolve => { responseDone = resolve; });
  const holding = http.request(server.base + '/presentations', { method: 'POST', headers: auth }, response => { response.resume(); response.on('end', responseDone); });
  holding.on('error', responseDone); holding.write('{');
  // A capabilities request on the same event loop confirms the first connection has been accepted.
  await server.request('/presentations/capabilities');
  const busy = await server.request('/presentations', { method: 'POST', body: payload() });
  assert.equal(busy.status, 409); assert.equal((await busy.json()).code, 'publish_busy');
  holding.end(); await done;
  const input = payload(); input.expiresInDays = 0; input.screens = [input.screens[0]];
  const ids = [];
  for (let i = 0; i < PRESENTATION_LIMITS.snapshots; i++) ids.push((await server.publish(input)).id);
  const full = await server.request('/presentations', { method: 'POST', body: input });
  assert.equal(full.status, 409); assert.equal((await full.json()).code, 'snapshot_limit');
  await server.request(`/presentations/${ids[0]}`, { method: 'DELETE' });
  assert.equal((await server.publish(input)).expiresAt, null);
});

test('aggregate image and request size limits do not leave partially published snapshots', async t => {
  const server = await setup(t), input = payload();
  const image = new PNG({ width: 1024, height: 900 }); image.data = randomBytes(image.data.length);
  const large = PNG.sync.write(image).toString('base64');
  input.screens = Array.from({ length: 7 }, (_, index) => ({ name: `Screen ${index}`, width: 1024, height: 900, pngBase64: large }));
  const response = await server.request('/presentations', { method: 'POST', body: input });
  assert.equal(response.status, 413); assert.equal((await response.json()).code, 'presentation_too_large');
  assert.deepEqual(await fs.readdir(path.join(server.directory, 'presentations')), []);
  const huge = await server.request('/presentations', { method: 'POST', body: ' '.repeat(PRESENTATION_LIMITS.requestBytes + 1) });
  assert.equal(huge.status, 413); assert.equal((await huge.json()).code, 'request_too_large');
  assert.deepEqual(await fs.readdir(path.join(server.directory, 'presentations')), []);
});
