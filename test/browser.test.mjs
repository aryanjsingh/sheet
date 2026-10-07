import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createBrowser } from '../src/server/browser.mjs';

class Page extends EventEmitter {
  closed = false;
  async setViewportSize(viewport) { this.viewport = viewport; }
  isClosed() { return this.closed; }
  async close() { if (!this.closed) { this.closed = true; this.emit('close'); } }
  async evaluate(_fn, keys) {
    if (this.closed) throw Error('Page closed');
    return Object.fromEntries(keys.map(key => [key, [1, 0, 0]]));
  }
}

class Context extends EventEmitter {
  pages = [];
  closed = false;
  constructor(options) { super(); this.options = options; }
  async newPage() {
    if (this.closed) throw Error('Context closed');
    const page = new Page();
    this.pages.push(page);
    return page;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(this.pages.map(page => page.close()));
    this.emit('close');
  }
}

class Browser extends EventEmitter {
  connected = true;
  contexts = [];
  closes = 0;
  isConnected() { return this.connected; }
  async newContext(options) {
    if (!this.connected) throw Error('Browser disconnected');
    const context = new Context(options);
    this.contexts.push(context);
    return context;
  }
  async disconnect() {
    if (!this.connected) return;
    this.connected = false;
    await Promise.all(this.contexts.map(context => context.close()));
    this.emit('disconnected');
  }
  async close() { this.closes++; await this.disconnect(); }
}

const fonts = { css: async () => '' };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('previews and exports share one process with isolated contexts; preview reset preserves exports', async t => {
  const instance = new Browser();
  let launches = 0;
  const browser = createBrowser(fonts, { launch: async () => { launches++; return instance; } });
  t.after(() => browser.close());
  const [first, second, colors] = await Promise.all([
    browser.openPreviewPage({ width: 600, height: 380 }),
    browser.openPreviewPage({ width: 300, height: 190 }),
    browser.oklab(['FFFFFF']),
  ]);
  assert.equal(launches, 1);
  assert.equal(instance.contexts.length, 2, 'preview and export context are distinct');
  assert.deepEqual(colors, { FFFFFF: [1, 0, 0] });
  assert.deepEqual(first.viewport, { width: 600, height: 380 });
  assert.deepEqual(second.viewport, { width: 300, height: 190 });
  const preview = instance.contexts.find(context => context.pages.includes(first));
  const exporting = instance.contexts.find(context => context !== preview);
  assert.ok(preview.pages.includes(second), 'concurrent previews share their context');
  await browser.resetPreviewContext();
  assert.equal(preview.closed, true);
  assert.equal(first.isClosed(), true);
  assert.equal(exporting.closed, false);
  assert.equal(instance.closes, 0, 'preview reset does not close Chromium');
  await browser.oklab(['000000']);
  assert.equal(exporting.pages.length, 1, 'export color page remains usable');
  await browser.openPreviewPage();
  assert.equal(launches, 1);
  assert.equal(instance.contexts.length, 3, 'only the preview context is replaced');
});

test('closing an individual context or page allows its replacement within the same process', async t => {
  const instance = new Browser();
  let launches = 0;
  const browser = createBrowser(fonts, { launch: async () => { launches++; return instance; } });
  t.after(() => browser.close());
  await browser.openPreviewPage();
  await instance.contexts[0].close();
  const replacement = await browser.openPreviewPage();
  assert.equal(replacement.isClosed(), false);
  await browser.oklab(['FFFFFF']);
  const exportContext = instance.contexts[2];
  await exportContext.pages[0].close();
  await browser.oklab(['000000']);
  assert.equal(exportContext.pages.length, 2, 'a closed color page is replaced');
  await exportContext.close();
  await browser.oklab(['FFFFFF']);
  assert.equal(instance.contexts.length, 4, 'a closed export context is replaced');
  assert.equal(launches, 1);
});

test('a disconnected Chromium is replaced once for concurrent preview and export requests', async t => {
  const instances = [];
  const browser = createBrowser(fonts, { launch: async () => { const instance = new Browser(); instances.push(instance); return instance; } });
  t.after(() => browser.close());
  await Promise.all([browser.openPreviewPage(), browser.oklab(['FFFFFF'])]);
  await instances[0].disconnect();
  await Promise.all([browser.openPreviewPage(), browser.oklab(['000000']), browser.openPreviewPage()]);
  assert.equal(instances.length, 2);
  assert.equal(instances[1].contexts.length, 2);
  assert.equal(instances[1].contexts.reduce((total, context) => total + context.pages.length, 0), 3);
});

test('a failed launch is retried on the next operation', async t => {
  let launches = 0;
  const browser = createBrowser(fonts, { launch: async () => { if (++launches === 1) throw Error('Launch failed'); return new Browser(); } });
  t.after(() => browser.close());
  await assert.rejects(browser.openPreviewPage(), /Launch failed/);
  assert.equal((await browser.openPreviewPage()).isClosed(), false);
  assert.equal(launches, 2);
});

test('reset during context creation discards the old context without overwriting its replacement', async t => {
  const instance = new Browser();
  const ready = deferred(), creating = deferred();
  const original = instance.newContext.bind(instance);
  let calls = 0;
  instance.newContext = async options => {
    const context = await original(options);
    if (++calls === 1) { creating.resolve(context); await ready.promise; }
    return context;
  };
  const browser = createBrowser(fonts, { launch: async () => instance });
  t.after(() => browser.close());
  const first = assert.rejects(browser.openPreviewPage(), /Preview context was reset/);
  const stale = await creating.promise;
  const resetting = browser.resetPreviewContext();
  const replacement = await browser.openPreviewPage();
  ready.resolve();
  await Promise.all([first, resetting]);
  assert.equal(stale.closed, true);
  assert.equal(replacement.isClosed(), false);
  await browser.openPreviewPage();
  assert.equal(instance.contexts.length, 2, 'late stale completion keeps the replacement cached');
  assert.equal(instance.closes, 0);
});

test('a late context from a disconnected process cannot replace the new process context', async t => {
  const instances = [new Browser(), new Browser()];
  const ready = deferred(), creating = deferred();
  const original = instances[0].newContext.bind(instances[0]);
  instances[0].newContext = async options => {
    const context = await original(options);
    creating.resolve();
    await ready.promise;
    return context;
  };
  let launches = 0;
  const browser = createBrowser(fonts, { launch: async () => instances[launches++] });
  t.after(() => browser.close());
  const first = assert.rejects(browser.openPreviewPage(), /Preview context was reset/);
  await creating.promise;
  await instances[0].disconnect();
  const replacement = await browser.openPreviewPage();
  ready.resolve();
  await first;
  assert.equal(replacement.isClosed(), false);
  await browser.openPreviewPage();
  assert.equal(instances[1].contexts.length, 1, 'new context survives late failure from the old process');
  assert.equal(launches, 2);
});

test('shutdown during launch closes the late process and never starts another', async () => {
  const launched = deferred(), started = deferred();
  const instance = new Browser();
  let launches = 0;
  const browser = createBrowser(fonts, { launch: () => { launches++; started.resolve(); return launched.promise; } });
  const opening = assert.rejects(browser.openPreviewPage(), /Rendering browser is closed/);
  await started.promise;
  const closing = browser.close();
  launched.resolve(instance);
  await Promise.all([opening, closing]);
  assert.equal(instance.closes, 1);
  assert.equal(instance.contexts.length, 0);
  await assert.rejects(browser.openPreviewPage(), /closed/);
  await assert.rejects(browser.oklab(['FFFFFF']), /closed/);
  await browser.close();
  assert.equal(launches, 1);
  assert.equal(instance.closes, 1);
});

test('shutdown owns the shared process and closes export and preview contexts together', async () => {
  const instance = new Browser();
  const browser = createBrowser(fonts, { launch: async () => instance });
  await Promise.all([browser.openPreviewPage(), browser.oklab(['FFFFFF'])]);
  await Promise.all([browser.close(), browser.close()]);
  assert.equal(instance.closes, 1);
  assert.equal(instance.contexts.every(context => context.closed), true);
  assert.equal(instance.contexts.every(context => context.pages.every(page => page.isClosed())), true);
  await browser.resetPreviewContext();
  await assert.rejects(browser.openPreviewPage(), /closed/);
});
