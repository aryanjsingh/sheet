import test from 'node:test';
import assert from 'node:assert/strict';

test('every guide topic loads and has content', async () => {
  const { GUIDES, SERVER_INSTRUCTIONS } = await import('../src/server/guide.mjs');
  assert.ok(SERVER_INSTRUCTIONS.length > 100);
  for (const [topic, text] of Object.entries(GUIDES)) assert.ok(typeof text === 'string' && text.length > 100, topic);
  assert.match(GUIDES['image-generation'], /picsum\.photos\/seed/);
});
