// Publish only rendered pixels. Cloud credentials and source documents stay on this server.
import { readCloudConfig } from './sync.mjs';
import { presentationSequence } from '../../public/app/presentation-model.mjs';

const fail = (message, status = 400) => Object.assign(Error(message), { status });
const idPattern = /^[\w-]{1,100}$/;
const sharePattern = /^[A-Za-z0-9_-]{43}$/;
const MAX_IMAGE = 4 * 1024 * 1024, MAX_TOTAL = 24 * 1024 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_RESPONSE = 128 * 1024;

async function responseJSON(response) {
  const invalid = () => fail('The sharing server returned an invalid response.', 502);
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE) { await response.body?.cancel(); throw invalid(); }
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) { await reader.cancel(); throw invalid(); }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw invalid(); }
  finally { reader.releaseLock(); }
}

export function shareRequest(file, input) {
  if (!file || input.fileId !== file.id) throw fail('Design file not found.', 404);
  if (!Number.isInteger(input.revision) || input.revision !== file.revision) throw fail('The design changed. Review your screens and create the link again.', 409);
  if (!['page', 'all', 'frames', 'selected'].includes(input.scope)) throw fail('Choose which screens to share.');
  if (!Array.isArray(input.boardIds) || input.boardIds.length > 100 || input.boardIds.some(id => typeof id !== 'string' || !idPattern.test(id))) throw fail('Invalid screen selection.');
  if (input.scope === 'page' && !file.pages.some(page => page.id === input.pageId)) throw fail('Choose a page in this file.');
  if (input.scope === 'frames' && (typeof input.frameBoardId !== 'string' || !idPattern.test(input.frameBoardId))) throw fail('Select a frame or overview board first.');
  if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 160 || /[\u0000-\u001f\u007f]/.test(input.title)) throw fail('Use a presentation title between 1 and 160 characters.');
  if (![0, 7, 30].includes(input.expiresInDays)) throw fail('Choose a valid link expiry.');
  const sequence = presentationSequence(file, input);
  if (!sequence.length) throw fail('There are no visible screens in this selection.');
  if (sequence.length > 100) throw fail('Share up to 100 screens at once. Choose a smaller selection.');
  return sequence;
}

export function createPresentations({ ws, browser, paths, readConfig = () => readCloudConfig(paths), fetchImpl = fetch }) {
  let publishing = null;
  const progress = fileId => publishing?.fileId === fileId ? { done: publishing.done, total: publishing.total } : null;
  async function configuration() {
    const config = await readConfig();
    if (!config) return null;
    const url = new URL(config.server);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !['https:', 'http:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw fail('The sharing server must use HTTPS.');
    if (typeof config.teamKey !== 'string' || config.teamKey.length < 32) throw fail('Reconnect to your team before sharing.');
    return { server: url.origin, teamKey: config.teamKey };
  }
  async function request(config, route, options = {}) {
    let response;
    try {
      response = await fetchImpl(`${config.server}${route}`, { ...options, redirect: 'error', signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.teamKey}` } });
    } catch { throw fail('The sharing server could not be reached. Try again when you are online.', 503); }
    let data;
    try { data = await responseJSON(response); }
    catch (error) { if (response.ok) throw error; data = {}; }
    if (!response.ok) {
      if (response.status === 404) throw fail('This team server needs the presentation sharing update.', 501);
      if (response.status === 401) throw fail('Reconnect to your team before sharing.', 401);
      if (response.status === 409 && data?.code === 'snapshot_limit') throw fail('The shared-link limit has been reached. Stop sharing an older link first.', 409);
      if (response.status === 409 && data?.code === 'publish_busy') throw fail('The sharing server is busy. Try again shortly.', 409);
      // Do not relay arbitrary server output (which could contain credentials or HTML).
      const messages = { 413: 'This presentation is too large. Choose fewer screens.', 429: 'The sharing server is busy. Try again shortly.', 507: 'The shared-link limit has been reached. Stop sharing an older link first.' };
      throw fail(messages[response.status] || 'The sharing server could not complete this request. Try again.', response.status >= 500 ? 503 : 400);
    }
    return data;
  }
  const withURL = (config, item) => {
    const date = value => typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value));
    if (!item || !sharePattern.test(item.id) || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 160 ||
      !date(item.createdAt) || !(item.expiresAt === null || date(item.expiresAt)) ||
      !Number.isInteger(item.screenCount) || item.screenCount < 1 || item.screenCount > 100 || !Number.isSafeInteger(item.sourceRevision) || item.sourceRevision < 0) throw fail('The sharing server returned an invalid link.', 502);
    return { id: item.id, title: item.title, createdAt: item.createdAt, expiresAt: item.expiresAt,
      screenCount: item.screenCount, sourceRevision: item.sourceRevision, url: `${config.server}/p/${item.id}` };
  };
  async function list(fileId) {
    if (!idPattern.test(fileId || '')) throw fail('Invalid design file.');
    ws.getFile(fileId);
    const config = await configuration();
    if (!config) return { configured: false, available: false, presentations: [], publishing: progress(fileId) };
    try {
      const result = await request(config, `/presentations?fileId=${encodeURIComponent(fileId)}`);
      if (!Array.isArray(result?.presentations) || result.presentations.length > 50) throw fail('The sharing server returned an invalid response.', 502);
      return { configured: true, available: true, presentations: result.presentations.map(item => withURL(config, item)), publishing: progress(fileId) };
    } catch (error) {
      return { configured: true, available: false, presentations: [], error: error.message, needsUpdate: error.status === 501, publishing: progress(fileId) };
    }
  }
  async function create(input) {
    if (publishing) throw fail('Another presentation is being prepared. Please wait.', 409);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('Invalid presentation options.');
    if (typeof input.fileId !== 'string' || !idPattern.test(input.fileId)) throw fail('Invalid design file.');
    const file = structuredClone(ws.getFile(input.fileId));
    const sequence = shareRequest(file, input);
    publishing = { fileId: file.id, done: 0, total: sequence.length };
    try {
      const config = await configuration();
      if (!config) throw fail('Connect to your team to create a shareable link.', 409);
      const capabilities = await request(config, '/presentations/capabilities');
      if (capabilities.version !== 1) throw fail('This team server needs the presentation sharing update.', 501);
      const screens = [];
      let total = 0;
      for (const entry of sequence) {
        let boxes;
        try { boxes = await browser.layout(file, entry.boardId); }
        catch { throw fail('A screen could not be prepared. Restart Sheet and try again. No link was created.', 500); }
        const box = boxes[entry.id];
        if (!box || !Number.isFinite(box.width) || !Number.isFinite(box.height) || box.width <= 0 || box.height <= 0) throw fail(`“${entry.board.name}” has no visible size to share.`);
        const scale = Math.min(1, 4096 / Math.max(box.width, box.height), Math.sqrt(12_000_000 / (box.width * box.height)));
        if (scale < 0.05) throw fail('An overview board is too large. Share its individual frames instead.');
        let bytes;
        try { bytes = await browser.capture(file, entry.id, { type: 'png', scale }); }
        catch { throw fail('A screen could not be rendered. Restart Sheet and try again. No link was created.', 500); }
        if (bytes.length < 33 || !bytes.subarray(0, 8).equals(signature)) throw fail('A screen could not be rendered. No link was created.', 500);
        const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
        if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000 || bytes.length > MAX_IMAGE) throw fail('A screen is too large to share. Choose a smaller frame.', 413);
        total += bytes.length;
        if (total > MAX_TOTAL) throw fail('This presentation is too large. Choose fewer screens.', 413);
        const name = String(entry.board.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160) || 'Untitled screen';
        screens.push({ name, width, height, pngBase64: bytes.toString('base64') });
        publishing.done++;
      }
      const result = await request(config, '/presentations', { method: 'POST', body: JSON.stringify({ sourceFileId: file.id,
        sourceRevision: file.revision, title: input.title.trim(), expiresInDays: input.expiresInDays, screens }) });
      return withURL(config, result);
    } finally { publishing = null; }
  }
  async function revoke(id) {
    if (!sharePattern.test(id)) throw fail('Invalid presentation link.');
    const config = await configuration();
    if (!config) throw fail('Connect to your team to manage shared links.', 409);
    await request(config, `/presentations/${id}`, { method: 'DELETE' });
    return { ok: true };
  }
  return { list, create, revoke, progress, get isPublishing() { return !!publishing; } };
}
