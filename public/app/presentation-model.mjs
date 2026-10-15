// Presentation reads the design tree without changing the editor's page or selection.
export const isPresentationVisible = node => !node.hidden && !/^(none)$/i.test(String(node.styles?.display || '').trim()) && !/^(hidden|collapse)$/i.test(String(node.styles?.visibility || '').trim());

export function selectedScreenIds(file, selection = []) {
  const wanted = new Set(selection), found = new Map();
  if (!wanted.size) return [];
  const visit = (node, screen) => {
    if (!isPresentationVisible(node)) return;
    if (wanted.has(node.id)) found.set(node.id, screen.id);
    for (const child of node.children || []) visit(child, screen);
  };
  for (const page of file?.pages || []) for (const board of page.children || []) {
    if (board.type !== 'artboard' || !isPresentationVisible(board) || !isPresentationVisible(page)) continue;
    if (wanted.has(board.id)) found.set(board.id, board.id);
    for (const child of board.children || []) visit(child, child.type === 'frame' ? child : board);
  }
  return [...new Set(selection.map(id => found.get(id)).filter(Boolean))];
}

export function presentationSequence(file, { scope = 'page', pageId = file?.activePageId, boardIds = [], frameBoardId } = {}) {
  const selected = new Set(boardIds), result = [];
  for (const page of file?.pages || []) {
    if (!isPresentationVisible(page) || (scope === 'page' && page.id !== pageId)) continue;
    for (const board of page.children || []) {
      if (board.type !== 'artboard' || !isPresentationVisible(board)) continue;
      const entry = (node, parentBoard = null) => ({ id: node.id, board: node, parentBoard, boardId: board.id, pageId: page.id, pageName: page.name || 'Untitled page' });
      if (scope !== 'frames' && (scope !== 'selected' || selected.has(board.id))) result.push(entry(board));
      if ((scope === 'frames' && board.id === frameBoardId) || scope === 'selected') {
        for (const frame of board.children || []) {
          if (frame.type === 'frame' && isPresentationVisible(frame) && (scope !== 'selected' || selected.has(frame.id))) result.push(entry(frame, board));
        }
      }
    }
  }
  return result;
}

export function initialPresentation(file, selection = []) {
  const boardIds = selectedScreenIds(file, selection);
  const selected = presentationSequence(file, { scope: 'selected', boardIds });
  const first = selected.find(entry => entry.id === boardIds[0]);
  const frameBoardId = first?.boardId;
  const scope = boardIds.length > 1 ? 'selected' : first?.parentBoard ? 'frames' : 'page';
  const sequence = presentationSequence(file, { scope, boardIds, frameBoardId });
  return { scope, boardIds, frameBoardId, sequence, index: presentationIndex(sequence, boardIds[0]) };
}

// Frames become standalone artboards only in the renderer's input; their design tree is untouched.
export function presentationBoard(entry, inheritedProperties = []) {
  if (!entry.parentBoard) return entry.board;
  const inherited = new Set(inheritedProperties);
  const styles = Object.fromEntries(Object.entries(entry.parentBoard.styles || {}).filter(([name]) => inherited.has(name) || name.startsWith('--')));
  Object.assign(styles, entry.board.styles);
  delete styles.right; delete styles.bottom;
  return { ...entry.board, type: 'artboard', styles };
}

export function presentationIndex(sequence, preferredId, previousIndex = 0) {
  if (!sequence.length) return -1;
  const match = sequence.findIndex(entry => entry.id === preferredId);
  return match >= 0 ? match : Math.max(0, Math.min(sequence.length - 1, previousIndex));
}

export function navigatePresentation(index, count, direction) {
  if (!count) return -1;
  if (direction === 'first') return 0;
  if (direction === 'last') return count - 1;
  return Math.max(0, Math.min(count - 1, index + direction));
}

const pixels = value => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  return /^\s*\d+(?:\.\d+)?(?:px)?\s*$/.test(value || '') ? Number.parseFloat(value) : 0;
};
export function presentationSize(board, measured = {}) {
  return {
    width: pixels(measured.width) || pixels(board?.styles?.width) || 1440,
    height: pixels(measured.height) || pixels(board?.styles?.height) || 900,
  };
}

export function presentationScale(size, area, mode = 'fit') {
  if (mode === 'actual') return 1;
  return Math.min(1, Math.max(1, area.width) / Math.max(1, size.width), Math.max(1, area.height) / Math.max(1, size.height));
}
