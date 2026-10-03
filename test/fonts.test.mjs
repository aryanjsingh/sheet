import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { promisify } from 'node:util';
import { isGenericFamily } from '../src/core/css.mjs';

const source = (await fs.readFile(new URL('../src/server/fonts.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export function createFonts', 'function createFonts');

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
