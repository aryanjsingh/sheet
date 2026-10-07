import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { promisify } from 'node:util';
import { isGenericFamily } from '../src/core/css.mjs';

const source = (await fs.readFile(new URL('../src/server/fonts.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export function createFonts', 'function createFonts');

async function service(t, fetch, options) {
  const dir = await fs.mkdtemp(path.resolve('.fonts-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const context = vm.createContext({ fs, path, promisify, isGenericFamily, AbortSignal, fetch, process: { platform: 'win32' }, execFile() {} });
  vm.runInContext(source, context);
  return { fonts: context.createFonts(dir, options), dir };
}

test('failed discovery coalesces callers and retries only after its cooldown', async t => {
  let requests = 0, time = 0;
  const offline = Error('offline');
  const metadata = { familyMetadataList: [{ family: 'Example Sans', category: 'sans-serif', fonts: { 400: {} }, axes: [] }] };
  const { fonts, dir } = await service(t, async () => {
    requests++;
    if (requests === 1) throw offline;
    return new Response(JSON.stringify(metadata));
  }, { now: () => time });
  const [fallback, strict] = await Promise.allSettled([fonts.google(), fonts.google({ strict: true })]);
  assert.equal(fallback.status, 'fulfilled');
  assert.equal(fallback.value.size, 0);
  assert.equal(strict.status, 'rejected');
  assert.equal(strict.reason, offline);
  await assert.rejects(fs.access(path.join(dir, 'google-fonts.json')));
  time = 29999;
  assert.equal((await fonts.google()).size, 0);
  await assert.rejects(fonts.google({ strict: true }), error => error === offline);
  assert.equal(await fonts.css(['Example Sans']), '');
  await assert.rejects(fonts.css(['Example Sans'], { strict: true }), error => error === offline);
  assert.equal(requests, 1);
  time = 30000;
  const recovered = await Promise.all([fonts.google(), fonts.google({ strict: true })]);
  assert.equal(recovered[0].get('example sans').family, 'Example Sans');
  assert.equal(recovered[0], recovered[1]);
  assert.equal(requests, 2);
  assert.equal((await fonts.google()).size, 1);
  assert.equal(requests, 2);
});

test('failed, empty and invalid font CSS use a cooldown and recover without restarting', async t => {
  let requests = 0, time = 0;
  const good = '@font-face{font-family:"Example Sans";src:url(example.woff2)}';
  const { fonts, dir } = await service(t, async () => {
    requests++;
    return requests === 1 ? new Response('unavailable', { status: 503 }) : requests === 2 ? new Response('') : requests === 3 ? new Response('not font CSS') : new Response(good);
  }, { now: () => time });
  await fs.writeFile(path.join(dir, 'google-fonts.json'), JSON.stringify({ familyMetadataList: [{ family: 'Example Sans', fonts: ['400'], axes: [] }] }));
  assert.equal(await fonts.css(['Example Sans']), '');
  await assert.rejects(fonts.css(['Example Sans'], { strict: true }), /could not be loaded/);
  assert.equal(requests, 1);
  time = 30000;
  await assert.rejects(fonts.css(['Example Sans'], { strict: true }), /empty/);
  assert.equal(await fonts.css(['Example Sans']), '');
  assert.equal(requests, 2);
  time = 60000;
  await assert.rejects(fonts.css(['Example Sans'], { strict: true }), /invalid/);
  time = 90000;
  assert.equal(await fonts.css(['Example Sans'], { strict: true }), good);
  assert.equal(await fonts.css(['Example Sans']), good);
  assert.equal(requests, 4);
  assert.equal(await fs.readFile(path.join(dir, 'css', 'Example_Sans.css'), 'utf8'), good);
});

test('font CSS callers share failures while other families remain available', async t => {
  let requests = 0, time = 0;
  const offline = Error('font offline');
  const good = '@font-face{font-family:"Available Sans";src:url(example.woff2)}';
  const { fonts, dir } = await service(t, async url => {
    requests++;
    if (url.includes('Example+Sans')) throw offline;
    return new Response(good);
  }, { now: () => time });
  await fs.writeFile(path.join(dir, 'google-fonts.json'), JSON.stringify({ familyMetadataList: [
    { family: 'Example Sans', fonts: ['400'], axes: [] },
    { family: 'Available Sans', fonts: ['400'], axes: [] },
  ] }));
  const [normal, strict] = await Promise.allSettled([fonts.css(['Example Sans']), fonts.css(['Example Sans'], { strict: true })]);
  assert.equal(normal.value, '');
  assert.equal(strict.reason, offline);
  assert.equal(requests, 1);
  assert.equal(await fonts.css(['Example Sans', 'Available Sans']), good);
  await assert.rejects(fonts.css(['Example Sans'], { strict: true }), error => error === offline);
  assert.equal(requests, 2);
  time = 30000;
  await assert.rejects(fonts.css(['Example Sans'], { strict: true }), error => error === offline);
  assert.equal(requests, 3);
});

test('font resolution recovers the same stack after discovery used a temporary fallback', async t => {
  let requests = 0, time = 0;
  const { fonts } = await service(t, async () => {
    requests++;
    if (requests === 1) throw Error('offline');
    return new Response(JSON.stringify({ familyMetadataList: [{ family: 'Example Sans', fonts: ['400', '700'], axes: [] }] }));
  }, { now: () => time });
  assert.equal((await fonts.resolve('Example Sans', '600')).fontFamily, 'system-ui, sans-serif');
  assert.equal((await fonts.resolve('Example Sans', '600')).fontFamily, 'system-ui, sans-serif');
  assert.equal(requests, 1);
  time = 30000;
  const recovered = await fonts.resolve('Example Sans', '600');
  assert.equal(recovered.fontFamily, '"Example Sans", system-ui, sans-serif');
  assert.equal(recovered.fontWeight, '700');
  assert.equal(await fonts.resolve('Example Sans', '600'), recovered);
  assert.equal(requests, 2);
});

test('valid font CSS remains usable from disk without a network request', async t => {
  const good = '@font-face{font-family:"Example Sans";src:url(example.woff2)}';
  const { fonts, dir } = await service(t, () => { throw Error('unexpected request'); });
  await fs.writeFile(path.join(dir, 'google-fonts.json'), JSON.stringify({ familyMetadataList: [{ family: 'Example Sans', fonts: ['400'], axes: [] }] }));
  await fs.mkdir(path.join(dir, 'css'));
  await fs.writeFile(path.join(dir, 'css', 'Example_Sans.css'), good);
  assert.equal(await fonts.css(['Example Sans'], { strict: true }), good);
});

test('generic-only preview fonts require no discovery or network request', async t => {
  const { fonts } = await service(t, () => { throw Error('unexpected request'); });
  assert.equal(await fonts.css(['system-ui', 'sans-serif', 'serif', 'ui-monospace'], { strict: true }), '');
});

for (const platform of ['win32', 'darwin']) test(`fonts fall back silently on ${platform} without fontconfig`, async t => {
  const dir = await fs.mkdtemp(path.resolve('.fonts-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'google-fonts.json'), JSON.stringify({ familyMetadataList: [{ family: 'Example Sans', category: 'sans-serif', fonts: ['400', '700'], axes: [] }] }));
  let calls = 0;
  const context = vm.createContext({ fs, path, promisify, isGenericFamily, process: { platform },
    execFile: (_cmd, _args, _options, callback) => { calls++; callback(Object.assign(Error('not installed'), { code: 'ENOENT' })); },
  });
  vm.runInContext(source, context);
  const fonts = context.createFonts(dir);
  assert.equal(Array.from(await fonts.list()).join(','), 'Example Sans');
  assert.equal((await fonts.resolve('Example Sans', '600')).fontWeight, '700');
  assert.equal((await fonts.resolve('Missing Font', '400')).fontFamily, 'system-ui, sans-serif');
  assert.match((await fonts.resolve('serif')).fontFamily, /Georgia/);
  assert.match((await fonts.resolve('monospace')).fontFamily, /Consolas/);
  assert.equal(calls, platform === 'win32' ? 0 : 1);
  if (platform === 'win32') assert.equal((await fonts.info(['system-ui'])).fontsPerFamily['system-ui'].length, 0);
});
