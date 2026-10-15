import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedScreenIds, presentationSequence, initialPresentation, presentationIndex, navigatePresentation, presentationSize, presentationScale, presentationBoard } from '../public/app/presentation-model.mjs';
import { INHERITED_TEXT_PROPS } from '../src/core/css.mjs';

const board = (id, options = {}) => ({ id, name: id, type: 'artboard', styles: { width: '390px', height: '844px' }, children: [], ...options });
const fixture = () => ({ id: 'file', activePageId: 'a', pages: [
  { id: 'a', name: 'App', children: [board('welcome', { children: [{ id: 'title', type: 'text', children: [] }] }), board('hidden', { hidden: true }), board('home'), { id: 'loose', type: 'frame', children: [] }] },
  { id: 'b', name: 'Checkout', children: [board('cart'), board('pay')] },
] });
const ids = sequence => sequence.map(entry => entry.id);

test('scope follows page and layer order while excluding hidden boards and loose layers', () => {
  const file = fixture(), snapshot = structuredClone(file);
  assert.deepEqual(ids(presentationSequence(file)), ['welcome', 'home']);
  assert.deepEqual(ids(presentationSequence(file, { scope: 'all' })), ['welcome', 'home', 'cart', 'pay']);
  assert.deepEqual(ids(presentationSequence(file, { scope: 'selected', boardIds: ['pay', 'home', 'hidden'] })), ['home', 'pay']);
  assert.deepEqual(file, snapshot, 'reading a sequence must not mutate the design');
});

test('selected descendants resolve to distinct visible enclosing boards in selection order', () => {
  assert.deepEqual(selectedScreenIds(fixture(), ['title', 'welcome', 'missing', 'hidden', 'pay']), ['welcome', 'pay']);
});

test('one selected descendant starts its page sequence at that board', () => {
  const file = fixture();
  file.pages[0].children[2].children.push({ id: 'home-text', children: [] });
  const state = initialPresentation(file, ['home-text']);
  assert.equal(state.scope, 'page');
  assert.equal(state.index, 1);
  assert.deepEqual(ids(state.sequence), ['welcome', 'home']);
});

test('multiple selected boards default to their selected sequence and focused first selection', () => {
  const state = initialPresentation(fixture(), ['pay', 'title']);
  assert.equal(state.scope, 'selected');
  assert.deepEqual(ids(state.sequence), ['welcome', 'pay']);
  assert.equal(state.index, 1);
  assert.equal(initialPresentation(fixture(), ['welcome', 'title']).scope, 'page');
});

test('empty, removed and hidden scopes have stable indices', () => {
  const file = fixture();
  assert.equal(initialPresentation(file).index, 0);
  assert.equal(presentationIndex([], 'gone', 3), -1);
  assert.equal(presentationIndex(presentationSequence(file), 'gone', 20), 1);
  assert.equal(presentationIndex(presentationSequence(file), 'welcome', 1), 0);
  file.pages[0].children.forEach(node => { node.hidden = true; });
  assert.equal(initialPresentation(file).index, -1);
  assert.deepEqual(presentationSequence(file, { scope: 'selected', boardIds: ['hidden'] }), []);
});

test('keyboard navigation clamps instead of wrapping and handles empty sequences', () => {
  assert.equal(navigatePresentation(0, 5, -1), 0);
  assert.equal(navigatePresentation(4, 5, 1), 4);
  assert.equal(navigatePresentation(2, 5, 1), 3);
  assert.equal(navigatePresentation(2, 5, 'first'), 0);
  assert.equal(navigatePresentation(2, 5, 'last'), 4);
  assert.equal(navigatePresentation(-1, 0, 1), -1);
});

test('intrinsic dimensions use real measurements and unmeasured CSS expressions use safe fallbacks', () => {
  assert.deepEqual(presentationSize(board('phone')), { width: 390, height: 844 });
  const intrinsic = board('long', { styles: { width: '100%', height: 'fit-content' } });
  assert.deepEqual(presentationSize(intrinsic), { width: 1440, height: 900 });
  assert.deepEqual(presentationSize(intrinsic, { width: 1366, height: 40824.5 }), { width: 1366, height: 40824.5 });
  assert.deepEqual(presentationSize({ styles: { width: -2, height: Infinity } }, { width: 0, height: NaN }), { width: 1440, height: 900 });
});

test('fit keeps very tall screens inside the stage and actual size remains scrollable', () => {
  const size = { width: 1440, height: 40824 }, area = { width: 600, height: 500 };
  const scale = presentationScale(size, area);
  assert.ok(size.width * scale <= area.width);
  assert.ok(size.height * scale <= area.height);
  assert.ok(scale < .02);
  assert.equal(presentationScale(size, area, 'actual'), 1);
  assert.equal(presentationScale({ width: 20, height: 20 }, area), 1);
});

test('large files keep lightweight ordered sequence entries with references to source boards', () => {
  const file = { activePageId: 'p0', pages: Array.from({ length: 55 }, (_, p) => ({ id: `p${p}`, name: `Page ${p}`, children: Array.from({ length: 10 }, (_, b) => board(`${p}-${b}`)) })) };
  const sequence = presentationSequence(file, { scope: 'all' });
  assert.equal(sequence.length, 550);
  assert.equal(sequence.at(-1).id, '54-9');
  assert.equal(sequence[0].board, file.pages[0].children[0]);
});

test('a selected screen within a master board presents direct frames in layer order', () => {
  const master = board('master', { children: [
    { id: 'header', type: 'frame', name: 'Header', styles: { width: '4000px', height: '120px' }, children: [] },
    { id: 'phone', type: 'frame', name: 'Phone', styles: { width: '390px', height: '844px' }, children: [{ id: 'phone-title', type: 'text', styles: {}, children: [] }] },
    { id: 'phone2', type: 'frame', name: 'Phone 2', styles: { width: '390px', height: '844px' }, children: [] },
  ] });
  const file = { activePageId: 'app', pages: [{ id: 'app', name: 'App', children: [master] }] };
  const state = initialPresentation(file, ['phone-title']);
  assert.equal(state.scope, 'frames');
  assert.equal(state.frameBoardId, 'master');
  assert.equal(state.index, 1);
  assert.deepEqual(ids(state.sequence), ['header', 'phone', 'phone2'], 'never guess which frame is a screen from its dimensions');
  const subset = initialPresentation(file, ['phone-title', 'phone2']);
  assert.equal(subset.scope, 'selected');
  assert.deepEqual(ids(subset.sequence), ['phone', 'phone2']);
  assert.deepEqual(ids(presentationSequence(file)), ['master']);
  assert.deepEqual(ids(presentationSequence(file, { scope: 'selected', boardIds: ['master', 'phone'] })), ['master', 'phone']);
});

test('visibility flags and CSS hiding exclude boards, frames and selected hidden descendants', () => {
  const file = fixture();
  file.pages[0].children[0].styles.display = 'none';
  file.pages[0].children[2].styles.visibility = 'hidden';
  assert.deepEqual(presentationSequence(file), []);
  assert.deepEqual(selectedScreenIds(file, ['title', 'home']), []);
  const visible = file.pages[1].children[0];
  visible.children = [
    { id: 'frame-hidden', type: 'frame', styles: { visibility: 'collapse' }, children: [{ id: 'deep', styles: {}, children: [] }] },
    { id: 'frame-visible', type: 'frame', styles: {}, children: [{ id: 'hidden-text', hidden: true, styles: {}, children: [] }] },
  ];
  assert.deepEqual(ids(presentationSequence(file, { scope: 'frames', frameBoardId: visible.id })), ['frame-visible']);
  assert.deepEqual(selectedScreenIds(file, ['deep', 'hidden-text']), []);
});

test('standalone frames inherit typography and local tokens without altering their parent or geometry', () => {
  const parentBoard = board('parent', { styles: { fontFamily: 'Inter', color: '#eee', padding: '50px', background: '#000', '--brand': '#123', fontSize: '14px' } });
  const frame = { id: 'screen', type: 'frame', styles: { left: '700px', top: '100px', right: '10px', width: '390px', height: '844px', fontSize: '16px' }, children: [] };
  const original = structuredClone({ frame, parentBoard });
  const result = presentationBoard({ board: frame, parentBoard }, INHERITED_TEXT_PROPS);
  assert.equal(result.type, 'artboard');
  assert.equal(result.styles.fontFamily, 'Inter');
  assert.equal(result.styles.color, '#eee');
  assert.equal(result.styles.fontSize, '16px');
  assert.equal(result.styles['--brand'], '#123');
  assert.equal(result.styles.padding, undefined);
  assert.equal(result.styles.background, undefined);
  assert.equal(result.styles.right, undefined);
  assert.equal(result.styles.width, '390px');
  assert.deepEqual({ frame, parentBoard }, original);
});
