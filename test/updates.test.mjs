import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createUpdates, githubToken } from '../src/server/updates.mjs';

const repo = 'aryanjsingh/sheet';
const api = `https://api.github.com/repos/${repo}`;
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const release = (version = '1.2.0', extras = {}) => ({ tag_name: `v${version}`, draft: false, prerelease: false,
  assets: ['mac-arm64', 'mac-x64', 'win-x64'].map((target, i) => ({ id: i + 10, name: `Sheet-${version}-${target}.zip`, state: 'uploaded', size: 4 })), ...extras });
const service = (fetchImpl, extras = {}) => createUpdates({ version: '1.1.2', platform: 'darwin', arch: 'arm64', tokenProvider: async () => null, fetchImpl, ...extras });

test('the release source accepts GitHub package and remote repository formats', async () => {
  for (const repository of [repo, `${repo}.git`, `github:${repo}`, `git@github.com:${repo}.git`, `https://github.com/${repo}.git`, `git+https://github.com/${repo}.git`, { type: 'git', url: `git+https://github.com/${repo}.git` }]) {
    const updates = service(async url => { assert.equal(url, `${api}/releases/latest`); return json(release()); }, { repository });
    assert.equal((await updates.check()).repository, repo);
  }
});

test('invalid repositories leave the service usable and report a safe check error', async () => {
  for (const repository of ['https://example.com/owner/repo.git', '../repo', 'owner/..', 'https://github.com/owner/repo?token=secret', 'git@example.com:owner/repo.git', 'github:../repo', null]) {
    let requests = 0;
    const updates = service(async () => { requests++; throw Error('must not fetch'); }, { repository });
    const status = await updates.check();
    assert.equal(status.status, 'error');
    assert.equal(status.error.code, 'INVALID_REPOSITORY');
    assert.equal(status.currentVersion, '1.1.2');
    assert.equal(status.available, false);
    assert.equal(status.repository, null);
    assert.ok(!JSON.stringify(status).includes('secret'));
    await assert.rejects(updates.download(), { code: 'INVALID_REPOSITORY' });
    assert.equal(requests, 0);
  }
});

test('macOS credentials fall back to Homebrew paths with a sanitized Finder-style PATH', async () => {
  const env = { PATH: '/usr/bin:/bin', GH_TOKEN: 'unrelated-token', GITHUB_TOKEN: 'unrelated-ci-token' };
  const commands = [];
  const token = await githubToken({ env, platform: 'darwin', execImpl: async (command, args, options) => {
    commands.push(command);
    assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com']);
    assert.equal(options.env.PATH, '/usr/bin:/bin');
    assert.equal(options.env.GH_TOKEN, undefined);
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    assert.ok(options.timeout > 0 && options.timeout <= 3000);
    assert.equal(options.maxBuffer, 16_384);
    if (command !== '/usr/local/bin/gh') throw Object.assign(Error('synthetic CLI error with sensitive stderr'), { code: 'ENOENT' });
    return { stdout: 'test-credential\n' };
  } });
  assert.equal(token, 'test-credential');
  assert.deepEqual(commands, ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']);
  assert.equal(env.GH_TOKEN, 'unrelated-token', 'credential lookup leaves the supplied environment unchanged');
});

test('an explicit update credential avoids CLI lookup and non-macOS lookup uses only PATH', async () => {
  const token = await githubToken({ env: { SHEET_UPDATE_GITHUB_TOKEN: ' test-credential\n' }, execImpl: async () => assert.fail('must not run gh') });
  assert.equal(token, 'test-credential');
  const commands = [];
  assert.equal(await githubToken({ env: { PATH: '/usr/bin:/bin' }, platform: 'win32', execImpl: async command => {
    commands.push(command); throw Error('not installed');
  } }), null);
  assert.deepEqual(commands, ['gh']);
});

test('update checks compare semantic versions and select the release for this machine', async () => {
  for (const [platform, arch, target] of [['darwin', 'arm64', 'mac-arm64'], ['darwin', 'x64', 'mac-x64'], ['win32', 'x64', 'win-x64']]) {
    const updates = service(async (url, options) => {
      assert.equal(url, `${api}/releases/latest`);
      assert.equal(options.redirect, 'manual');
      return json(release('1.10.0'));
    }, { version: '1.9.0', platform, arch });
    const status = await updates.check();
    assert.equal(status.status, 'available');
    assert.equal(status.available, true);
    assert.equal(status.latestVersion, '1.10.0');
    assert.equal(status.asset.name, `Sheet-1.10.0-${target}.zip`);
  }
  for (const version of ['1.2.0', '1.3.0', '1.2.0+local.1']) {
    const updates = service(async () => json(release('1.2.0')), { version });
    assert.equal((await updates.check()).status, 'current');
    await assert.rejects(updates.download(), { code: 'NO_UPDATE' });
  }
  const prerelease = service(async () => json(release('1.2.0')), { version: '1.2.0-beta.2' });
  assert.equal((await prerelease.check()).available, true);
});

test('inaccessible, failed, unsupported and incomplete release feeds never report current', async () => {
  const cases = [
    [async () => new Response(null, { status: 404 }), {}, 'RELEASE_UNAVAILABLE'],
    [async () => new Response(null, { status: 401 }), {}, 'AUTH_REQUIRED'],
    [async () => new Response(null, { status: 403 }), {}, 'ACCESS_DENIED'],
    [async () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }), {}, 'RATE_LIMITED'],
    [async () => new Response(null, { status: 429 }), {}, 'RATE_LIMITED'],
    [async () => { throw Error('private network details'); }, {}, 'NETWORK_ERROR'],
    [async () => { throw new DOMException('timeout', 'TimeoutError'); }, {}, 'TIMEOUT'],
    [async () => json(release('1.2.0', { draft: true })), {}, 'INVALID_RELEASE'],
    [async () => json(release('1.2.0-beta.1', { prerelease: true })), {}, 'INVALID_RELEASE'],
    [async () => json(release('banana')), {}, 'INVALID_RELEASE'],
    [async () => json(release('1.2.0', { assets: [] })), {}, 'ASSET_UNAVAILABLE'],
    [async () => { throw Error('must not fetch'); }, { platform: 'linux' }, 'UNSUPPORTED_PLATFORM'],
  ];
  for (const [fetchImpl, config, code] of cases) {
    const status = await service(fetchImpl, config).check();
    assert.equal(status.status, 'error', code);
    assert.equal(status.available, false, code);
    assert.equal(status.error.code, code);
    assert.ok(!JSON.stringify(status).includes('private network details'));
  }
});

test('checks cache results, deduplicate concurrent requests, and refresh on request', async () => {
  let calls = 0, finish;
  const updates = service(async () => { calls++; await new Promise(resolve => { finish = resolve; }); return json(release()); });
  const checks = [updates.check(), updates.check({ force: true })];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  finish();
  const statuses = await Promise.all(checks);
  statuses[0].asset.name = 'edited by caller';
  assert.equal((await updates.check()).asset.name, 'Sheet-1.2.0-mac-arm64.zip');
  const refresh = updates.check({ force: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  finish();
  await refresh;
});

test('a concurrent refresh cannot clear or replace a download release snapshot', async () => {
  let checks = 0, finishRefresh;
  const downloads = [];
  const updates = service(async url => {
    if (url.endsWith('/latest')) {
      checks++;
      if (checks === 2) {
        await new Promise(resolve => { finishRefresh = resolve; });
        return json(release('2.0.0'));
      }
      return json(release('1.2.0'));
    }
    downloads.push(url);
    return new Response('test', { headers: { 'content-type': 'application/octet-stream', 'content-length': '4' } });
  });
  const checking = updates.check({ force: true });
  // This download shares the first check. Its continuation overlaps the next
  // forced check, which used to clear the globally selected asset.
  const downloading = updates.download();
  const refreshing = checking.then(() => updates.check({ force: true }));
  const firstStatus = await checking;
  assert.deepEqual(firstStatus.asset, { name: 'Sheet-1.2.0-mac-arm64.zip', size: 4 });
  const downloaded = await downloading;
  assert.equal(downloaded.filename, 'Sheet-1.2.0-mac-arm64.zip');
  assert.equal(await new Response(downloaded.stream).text(), 'test');
  assert.deepEqual(downloads, [`${api}/releases/assets/10`]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 2);
  finishRefresh();
  assert.equal((await refreshing).latestVersion, '2.0.0');
});

test('private release download keeps the credential on the GitHub API and verifies the archive', async () => {
  const bytes = Buffer.from('test');
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const metadata = release();
  metadata.assets[0].digest = digest;
  const urls = [];
  const updates = service(async (url, options) => {
    urls.push(url);
    if (url === `${api}/releases/latest`) { assert.equal(options.headers.Authorization, 'Bearer secret'); return json(metadata); }
    if (url === `${api}/releases/assets/10`) {
      assert.equal(options.headers.Authorization, 'Bearer secret');
      assert.equal(options.headers.Accept, 'application/octet-stream');
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/github-production-release-asset/file?signature=test' } });
    }
    assert.equal(options.headers.Authorization, undefined);
    return new Response(bytes, { headers: { 'content-type': 'application/octet-stream', 'content-length': '4' } });
  }, { tokenProvider: async () => 'secret' });
  const status = await updates.check();
  assert.ok(!JSON.stringify(status).includes('secret'));
  const result = await updates.download();
  assert.equal(result.filename, 'Sheet-1.2.0-mac-arm64.zip');
  assert.equal(result.size, 4);
  assert.equal(result.contentType, 'application/zip');
  assert.equal(await new Response(result.stream).text(), 'test');
  assert.equal(urls.filter(url => url.endsWith('/releases/latest')).length, 2, 'download checks the feed again');
});

test('update downloads reject untrusted redirects, metadata, truncated archives and checksums', async () => {
  for (const destination of ['https://example.com/update.zip', 'http://github.com/file', 'https://user:password@github.com/file', 'https://github.com:8443/file']) {
    let requests = 0;
    const updates = service(async url => {
      requests++;
      return url.endsWith('/latest') ? json(release()) : new Response(null, { status: 302, headers: { location: destination } });
    });
    await assert.rejects(updates.download(), { code: 'INVALID_DOWNLOAD' });
    assert.equal(requests, 2, 'an untrusted redirect is never followed');
  }
  const metadataDownload = service(async url => url.endsWith('/latest') ? json(release()) : json({ name: 'metadata' }));
  await assert.rejects(metadataDownload.download(), { code: 'INVALID_DOWNLOAD' });
  const lengthMismatch = service(async url => url.endsWith('/latest') ? json(release()) : new Response('bad', { headers: { 'content-length': '3' } }));
  await assert.rejects(lengthMismatch.download(), { code: 'INVALID_DOWNLOAD' });
  const truncated = service(async url => url.endsWith('/latest') ? json(release()) : new Response('bad'));
  await assert.rejects(new Response((await truncated.download()).stream).arrayBuffer(), { code: 'INCOMPLETE_DOWNLOAD' });
  const corrupt = release();
  corrupt.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  const checksumMismatch = service(async url => url.endsWith('/latest') ? json(corrupt) : new Response('test'));
  await assert.rejects(new Response((await checksumMismatch.download()).stream).arrayBuffer(), { code: 'INVALID_DOWNLOAD' });
});
