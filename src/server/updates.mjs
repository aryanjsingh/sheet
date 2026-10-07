// Published GitHub releases are the update feed. Downloads stay on this server so
// a private-repository credential never reaches the editor or a redirected host.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const exec = promisify(execFile);
const API = 'https://api.github.com';
const API_VERSION = '2026-03-10';
const REPOSITORY = 'aryanjsingh/sheet';

function repositorySlug(value) {
  let repository = typeof value === 'object' && value !== null ? value.url : value;
  if (typeof repository !== 'string') throw new UpdateError('INVALID_REPOSITORY', 'The update repository must be owner/repository or a GitHub repository URL.', 500);
  repository = repository.trim().replace(/^git\+/, '').replace(/^github:/, '').replace(/^git@github\.com:/i, '');
  if (repository.startsWith('https://')) {
    let url;
    try { url = new URL(repository); } catch { /* checked below */ }
    if (!url || url.hostname !== 'github.com' || url.username || url.password || url.port || url.search || url.hash) {
      throw new UpdateError('INVALID_REPOSITORY', 'The update repository URL must point to GitHub.', 500);
    }
    repository = url.pathname.replace(/^\/|\/$/g, '');
  }
  repository = repository.replace(/\.git$/, '');
  const parts = repository.split('/');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || parts.some(part => part === '.' || part === '..')) {
    throw new UpdateError('INVALID_REPOSITORY', 'The update repository must be owner/repository.', 500);
  }
  return repository;
}

export class UpdateError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = 'UpdateError';
    this.code = code;
    this.status = status;
  }
}

function semver(value) {
  const match = typeof value === 'string' && value.match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?$/);
  if (!match) return null;
  const prerelease = match[4]?.split('.') || [];
  if (prerelease.some(part => /^\d+$/.test(part) && part.length > 1 && part[0] === '0')) return null;
  return { version: value.replace(/^v/, ''), numbers: match.slice(1, 4).map(BigInt), prerelease };
}

// Semver build metadata does not affect precedence; numeric prerelease fields
// sort before words, and a stable release follows its prereleases.
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i] ? 1 : -1;
  if (!a.prerelease.length || !b.prerelease.length) return a.prerelease.length ? -1 : b.prerelease.length ? 1 : 0;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i], y = b.prerelease[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export async function githubToken({ env = process.env, platform = process.platform, execImpl = exec } = {}) {
  if (env.SHEET_UPDATE_GITHUB_TOKEN) return env.SHEET_UPDATE_GITHUB_TOKEN.trim();
  // Use an existing github.com CLI login, not unrelated generic CI tokens.
  const cliEnv = { ...env };
  delete cliEnv.GH_TOKEN;
  delete cliEnv.GITHUB_TOKEN;
  // Finder and Dock launches often have only system directories in PATH.
  const commands = ['gh', ...(platform === 'darwin' ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'] : [])];
  const deadline = Date.now() + 3000;
  for (const command of commands) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) break;
    try {
      const { stdout } = await execImpl(command, ['auth', 'token', '--hostname', 'github.com'], { env: cliEnv, timeout, maxBuffer: 16_384, windowsHide: true });
      const token = stdout.trim();
      if (token) return token;
    } catch { /* Keep command stderr and credentials out of update status. */ }
  }
  return null; // Public repositories do not require credentials.
}

function requestError(response) {
  if (response.status === 429 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
    return new UpdateError('RATE_LIMITED', 'GitHub is limiting update checks. Try again later.', 503);
  }
  if (response.status === 401) return new UpdateError('AUTH_REQUIRED', 'GitHub update credentials were rejected. Sign in again or replace SHEET_UPDATE_GITHUB_TOKEN.', 503);
  if (response.status === 403) return new UpdateError('ACCESS_DENIED', 'GitHub denied access to updates. The account or update token needs repository Contents read access.', 503);
  if (response.status === 404) return new UpdateError('RELEASE_UNAVAILABLE', 'No published release could be accessed. For a private repository, sign in with GitHub CLI or set SHEET_UPDATE_GITHUB_TOKEN.', 503);
  return new UpdateError('GITHUB_ERROR', `GitHub could not provide updates (HTTP ${response.status}). Try again later.`, 503);
}

function safeDownloadURL(value, base) {
  let url;
  try { url = new URL(value, base); } catch { throw new UpdateError('INVALID_DOWNLOAD', 'GitHub returned an invalid update download address.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com'].includes(url.hostname)) {
    throw new UpdateError('INVALID_DOWNLOAD', 'The update download did not point to a trusted GitHub host.');
  }
  return url;
}

export function createUpdates({ version, repository = process.env.SHEET_UPDATE_REPOSITORY || REPOSITORY, platform = process.platform, arch = process.arch,
  fetchImpl = globalThis.fetch, tokenProvider = githubToken, now = Date.now, cacheMs = 300_000, timeoutMs = 15_000, downloadTimeoutMs = 1_800_000 } = {}) {
  const current = semver(version);
  if (!current) throw new UpdateError('INVALID_VERSION', 'The installed Sheet version is invalid.', 500);
  let configurationError = null;
  try { repository = repositorySlug(repository); }
  catch (error) {
    configurationError = error instanceof UpdateError ? error : new UpdateError('INVALID_REPOSITORY', 'The update repository configuration is invalid.', 500);
    repository = null; // Never expose a malformed URL that might contain credentials.
  }
  const target = platform === 'darwin' && ['arm64', 'x64'].includes(arch) ? `mac-${arch}` : platform === 'win32' && arch === 'x64' ? 'win-x64' : null;
  const repoURL = `${API}/repos/${repository}`;
  let cached = null, cachedAt = 0, pending = null;

  async function readToken() {
    let token;
    try { token = await tokenProvider(); }
    catch { throw new UpdateError('AUTH_CONFIGURATION', 'Update credentials could not be read.', 503); }
    if (token && (typeof token !== 'string' || /\s/.test(token))) throw new UpdateError('AUTH_CONFIGURATION', 'The update token is invalid.', 503);
    return token;
  }

  async function request(url, token, { accept = 'application/vnd.github+json', signal, timeout = timeoutMs } = {}) {
    const address = safeDownloadURL(url);
    const headers = { Accept: accept, 'User-Agent': `Sheet/${current.version}`, 'X-GitHub-Api-Version': API_VERSION };
    // Signed asset redirects do not need, and must never receive, our token.
    if (token && address.hostname === 'api.github.com') headers.Authorization = `Bearer ${token}`;
    try {
      return await fetchImpl(address.href, { headers, redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new UpdateError('TIMEOUT', 'The update request timed out or was cancelled. Try again.', 503);
      throw new UpdateError('NETWORK_ERROR', 'GitHub could not be reached. Check your connection and try again.', 503);
    }
  }

  async function fetchStatus() {
    let selectedAsset = null;
    const base = { currentVersion: current.version, latestVersion: null, available: false, repository, releaseUrl: null, asset: null, checkedAt: new Date(now()).toISOString() };
    try {
      if (configurationError) throw configurationError;
      if (!target) throw new UpdateError('UNSUPPORTED_PLATFORM', 'Sheet updates are available for macOS arm64, macOS x64, and Windows x64.', 400);
      const response = await request(`${repoURL}/releases/latest`, await readToken());
      if (!response.ok) { await response.body?.cancel(); throw requestError(response); }
      let release;
      try { release = await response.json(); }
      catch { throw new UpdateError('INVALID_RELEASE', 'GitHub returned an unreadable update release.'); }
      const latest = semver(release?.tag_name);
      if (!latest || latest.prerelease.length || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
        throw new UpdateError('INVALID_RELEASE', 'GitHub did not return a valid published stable Sheet release.');
      }
      base.latestVersion = latest.version;
      base.releaseUrl = `https://github.com/${repository}/releases/tag/${encodeURIComponent(release.tag_name)}`;
      const name = `Sheet-${latest.version}-${target}.zip`;
      const asset = release.assets.find(item => item.name === name && item.state === 'uploaded' && Number.isSafeInteger(item.id) && item.id > 0 && Number.isSafeInteger(item.size) && item.size > 0);
      if (asset) {
        selectedAsset = { id: asset.id, name, size: asset.size, digest: typeof asset.digest === 'string' && /^sha256:[a-f\d]{64}$/i.test(asset.digest) ? asset.digest.toLowerCase() : null };
        base.asset = { name, size: asset.size };
      }
      if (compare(latest, current) <= 0) return { status: { ...base, status: 'current', error: null }, asset: selectedAsset };
      if (!selectedAsset) throw new UpdateError('ASSET_UNAVAILABLE', `Sheet ${latest.version} is published but its ${target} download is unavailable. Try again later.`, 503);
      return { status: { ...base, status: 'available', available: true, error: null }, asset: selectedAsset };
    } catch (error) {
      const known = error instanceof UpdateError ? error : new UpdateError('UPDATE_ERROR', 'The update could not be checked. Try again later.');
      return { status: { ...base, status: 'error', error: { code: known.code, message: known.message } }, asset: null };
    }
  }

  // Keep the private download asset bound to its release check. A concurrent
  // refresh must not clear or replace the asset an in-flight download selected.
  async function checkSnapshot({ force = false } = {}) {
    const lifetime = cached?.status.status === 'error' ? Math.min(cacheMs, 30_000) : cacheMs;
    if (!force && cached && now() - cachedAt < lifetime) return cached;
    if (!pending) pending = fetchStatus().then(result => { cached = result; cachedAt = now(); return result; }).finally(() => { pending = null; });
    return pending;
  }

  async function check(options = {}) {
    return structuredClone((await checkSnapshot(options)).status);
  }

  async function download({ signal } = {}) {
    const { status, asset: checkedAsset } = await checkSnapshot({ force: true });
    if (status.error) throw new UpdateError(status.error.code, status.error.message, 503);
    if (!status.available || !checkedAsset) throw new UpdateError('NO_UPDATE', 'You already have the latest published Sheet version.', 409);
    const asset = { ...checkedAsset }, token = await readToken();
    // One deadline covers every redirect and the stream, including slow downloads.
    const deadline = AbortSignal.timeout(downloadTimeoutMs);
    const downloadSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let url = `${repoURL}/releases/assets/${asset.id}`, response;
    for (let redirects = 0; redirects <= 5; redirects++) {
      response = await request(url, token, { accept: 'application/octet-stream', signal: downloadSignal, timeout: downloadTimeoutMs });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === 5) throw new UpdateError('INVALID_DOWNLOAD', 'GitHub did not provide a valid update download.');
      url = safeDownloadURL(location, url).href;
    }
    if (!response.ok) { await response.body?.cancel(); throw requestError(response); }
    if (!response.body || /json|text\/html/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      throw new UpdateError('INVALID_DOWNLOAD', 'GitHub returned metadata instead of an update archive.');
    }
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== asset.size) {
      await response.body.cancel();
      throw new UpdateError('INVALID_DOWNLOAD', 'The update download size did not match its published release.');
    }
    let received = 0, lastChunk;
    const hash = asset.digest ? createHash('sha256') : null;
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > asset.size) throw new UpdateError('INVALID_DOWNLOAD', 'The update archive exceeded its published size.');
        hash?.update(chunk);
        // Hold the final chunk until validation: a Content-Length consumer must
        // not see a completed download before the checksum has been checked.
        if (lastChunk) controller.enqueue(lastChunk);
        lastChunk = chunk;
      },
      flush(controller) {
        if (received !== asset.size) throw new UpdateError('INCOMPLETE_DOWNLOAD', 'The update download was incomplete. Try again.');
        if (hash && `sha256:${hash.digest('hex')}` !== asset.digest) throw new UpdateError('INVALID_DOWNLOAD', 'The update archive did not match its published checksum.');
        if (lastChunk) controller.enqueue(lastChunk);
      },
    }));
    return { stream, filename: asset.name, size: asset.size, version: status.latestVersion, contentType: 'application/zip' };
  }

  return { check, download };
}
