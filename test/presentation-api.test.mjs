import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright';
import { startSheet } from '../src/server/main.mjs';
import { createWorkspace } from '../src/server/workspace.mjs';
import { sheetPaths } from '../src/server/paths.mjs';

test('local presentation HTTP endpoints enforce authorization, origin checks and bounded safe requests', async t => {
  // These tests exercise HTTP boundaries only. Never open a rendering browser or contact a remote service.
  t.mock.method(chromium, 'launch', async () => { throw Error('No renderer in this presentation HTTP test'); });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw Error('External requests are disabled in this test');
    return nativeFetch(input, options);
  });
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-presentation-api-'));
  let sheet, upstream;
  t.after(async () => {
    await sheet?.stop();
    if (upstream) await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const paths = sheetPaths(dataDir), workspace = await createWorkspace(paths);
  const fileId = workspace.activeFileId;
  const board = await workspace.apply(fileId, 'create_artboard', { name: 'Test screen', styles: { width: '200px', height: '300px' } });
  sheet = await startSheet({ port: 4357, dataDir });
  const initial = await fetch(`${sheet.origin}/api/bootstrap`).then(response => response.json());
  const token = initial.token, file = initial.file;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const options = () => ({ fileId, revision: file.revision, scope: 'selected', boardIds: [board.id], title: 'Example walkthrough', expiresInDays: 7 });
  const request = (route, { method = 'GET', body, requestHeaders = headers } = {}) => fetch(`${sheet.origin}${route}`, {
    method, headers: requestHeaders, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const routes = [
    [`/api/presentations?fileId=${fileId}`, 'GET'],
    ['/api/presentations', 'POST'],
    [`/api/presentations/progress?fileId=${fileId}`, 'GET'],
    [`/api/presentations/${'a'.repeat(43)}`, 'DELETE'],
  ];

  await t.test('all presentation operations reject missing or incorrect local tokens', async () => {
    for (const [route, method] of routes) for (const requestHeaders of [{}, { Authorization: 'Bearer wrong-local-token' }]) {
      const response = await request(route, { method, requestHeaders });
      assert.equal(response.status, 401, `${method} ${route}`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { error: 'Unauthorized' });
    }
  });

  await t.test('cross-origin requests are forbidden even with the correct token', async () => {
    for (const [route, method] of routes) {
      const response = await request(route, { method, requestHeaders: { ...headers, Origin: 'https://untrusted.example' } });
      assert.equal(response.status, 403, `${method} ${route}`); assert.equal(await response.text(), 'Forbidden');
    }
    const allowed = await request(`/api/presentations?fileId=${fileId}`, { requestHeaders: { ...headers, Origin: sheet.origin } });
    assert.equal(allowed.status, 200);
  });

  await t.test('unconfigured sharing returns a safe empty state and never begins rendering', async () => {
    const response = await request(`/api/presentations?fileId=${fileId}`);
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { configured: false, available: false, presentations: [], publishing: null });
    assert.deepEqual(await request(`/api/presentations/progress?fileId=${fileId}`).then(result => result.json()), { publishing: null });
    const create = await request('/api/presentations', { method: 'POST', body: options() });
    assert.equal(create.status, 409); assert.match((await create.json()).error, /Connect to your team/);
    const revoke = await request(`/api/presentations/${'a'.repeat(43)}`, { method: 'DELETE' });
    assert.equal(revoke.status, 409); assert.match((await revoke.json()).error, /Connect to your team/);
    assert.deepEqual(await request(`/api/presentations/progress?fileId=${fileId}`).then(result => result.json()), { publishing: null });
  });

  await t.test('invalid selections, revision, expiry and title fail before any remote request', async () => {
    const cases = [
      [null, 400], [[], 400], [{}, 400],
      [{ ...options(), fileId: '../escape' }, 400],
      [{ ...options(), revision: file.revision + 1 }, 409],
      [{ ...options(), scope: 'unknown' }, 400],
      [{ ...options(), scope: 'page', pageId: 'missing-page' }, 400],
      [{ ...options(), boardIds: [1] }, 400],
      [{ ...options(), boardIds: ['../escape'] }, 400],
      [{ ...options(), boardIds: [] }, 400],
      [{ ...options(), title: 'a'.repeat(161) }, 400],
      [{ ...options(), expiresInDays: 365 }, 400],
    ];
    for (const [body, status] of cases) {
      const response = await request('/api/presentations', { method: 'POST', body });
      assert.equal(response.status, status);
      const text = await response.text(); assert.ok(text.includes('error')); assert.ok(!text.includes(token));
    }
    const malformed = await request('/api/presentations', { method: 'POST', body: '{' });
    assert.equal(malformed.status, 400);
    const invalidFile = await request('/api/presentations?fileId=..%2Fescape');
    assert.equal(invalidFile.status, 400); assert.match((await invalidFile.json()).error, /Invalid design file/);
    const missingFile = await request('/api/presentations?fileId=missing-file');
    assert.equal(missingFile.status, 400); assert.match((await missingFile.json()).error, /File not found/);
  });

  await t.test('the presentation options body is limited to 24,000 bytes', async () => {
    const response = await request('/api/presentations', { method: 'POST', body: { ...options(), padding: 'x'.repeat(24_001) } });
    assert.equal(response.status, 413); assert.match((await response.json()).error, /Request too large/);
    assert.deepEqual(await request(`/api/presentations/progress?fileId=${fileId}`).then(result => result.json()), { publishing: null });
  });

  await t.test('upstream errors cannot return team credentials or arbitrary server content', async () => {
    const teamKey = 'private-upstream-key-'.repeat(3);
    upstream = http.createServer((_req, res) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: `Credentials: ${teamKey}`, detail: '<script>private data</script>' })); });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    await fs.writeFile(path.join(paths.system, 'cloud.json'), JSON.stringify({ server: `http://127.0.0.1:${upstream.address().port}`, teamKey }), { mode: 0o600 });
    const response = await request(`/api/presentations?fileId=${fileId}`), text = await response.text();
    assert.equal(response.status, 200);
    const state = JSON.parse(text); assert.equal(state.configured, true); assert.equal(state.available, false); assert.deepEqual(state.presentations, []);
    for (const sensitive of [teamKey, token, 'Credentials', '<script>', 'private data', 'teamKey']) assert.ok(!text.includes(sensitive));
    const create = await request('/api/presentations', { method: 'POST', body: options() });
    assert.equal(create.status, 503); assert.ok(!(await create.text()).includes(teamKey));
    await fs.rm(path.join(paths.system, 'cloud.json'));
  });

  const final = await fetch(`${sheet.origin}/api/bootstrap`).then(response => response.json());
  assert.deepEqual(final.file, initial.file, 'Rejected sharing requests must not change the design');
});
