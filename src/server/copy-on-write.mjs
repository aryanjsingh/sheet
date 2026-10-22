// Copy-on-write drafts for edits on large designs. Copying a 30k-layer file and diffing every
// layer cost ~150 ms per edit; a draft instead copies only the top-level boards an edit
// references and shares the rest. Shared boards are frozen, so an edit that reaches past its
// prediction throws (strict mode) instead of changing the live file, and the caller retries
// with a full copy.
import { clone } from '../core/document.mjs';

const indexes = new WeakMap(); // file → { revision, boards: Map nodeId → top-level node id }
function boardIndex(file) {
  const held = indexes.get(file);
  if (held?.revision === file.revision) return held.boards;
  const boards = new Map();
  const visit = (node, board) => { boards.set(node.id, board); for (const c of node.children || []) visit(c, board); };
  for (const page of file.pages) for (const node of page.children || []) visit(node, node.id);
  indexes.set(file, { revision: file.revision, boards });
  return boards;
}

function freeze(node) {
  if (Object.isFrozen(node)) return;
  for (const value of Object.values(node)) if (value && typeof value === 'object') freeze(value);
  Object.freeze(node);
}

// Every top-level board whose layers appear anywhere in value (args or a patch).
export function boardsReferenced(file, value) {
  const index = boardIndex(file), found = new Set();
  const visit = v => {
    if (typeof v === 'string') { const board = index.get(v); if (board) found.add(board); }
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { const board = index.get(k); if (board) found.add(board); visit(x); }
  };
  visit(value);
  return found;
}

// A complete file that owns its file-level fields, pages and the listed boards.
export function draftOf(file, boards) {
  const { pages, ...fields } = file;
  const draft = clone(fields);
  draft.pages = pages.map(({ children, ...page }) => ({ ...clone(page), children: (children || []).map(node => {
    if (boards.has(node.id)) return clone(node);
    freeze(node);
    return node;
  }) }));
  return draft;
}

// Before and after views limited to the copied boards, for diff and invert. Null when the edit
// added, removed or reordered pages or boards; the caller then compares the whole files.
export function changedViews(before, after, boards) {
  if (before.pages.length !== after.pages.length) return null;
  for (let i = 0; i < before.pages.length; i++) {
    const a = before.pages[i], b = after.pages[i];
    if (a.id !== b.id || a.children.length !== b.children.length || a.children.some((n, j) => n.id !== b.children[j].id)) return null;
  }
  const view = file => ({ ...file, pages: file.pages.map(p => ({ ...p, children: p.children.filter(n => boards.has(n.id)) })) });
  return [view(before), view(after)];
}

export const isFrozenWrite = error => error instanceof TypeError && /read[- ]only|not extensible|Cannot (assign|add|delete|define)|frozen/i.test(error.message);
