// Stable references use existing file/layer IDs; no alias database or public hosting.
export function selectionLink(origin, fileId, nodeIds = [], pageId) {
  const url = new URL('/', origin);
  url.searchParams.set('file', fileId);
  // Derive the current page from the layers when opening, so moving a layer keeps its link valid.
  if (!nodeIds.length && pageId) url.searchParams.set('page', pageId);
  for (const id of new Set(nodeIds)) url.searchParams.append('node', id);
  return url.href;
}

export function parseReference(value) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Expected a Sheet file ID or link.');
  value = value.trim();
  if (/^[A-Za-z0-9_-]+$/.test(value)) return { fileId: value, nodeIds: [] };
  let url;
  try { url = new URL(value); } catch { throw Error('Invalid Sheet link. Copy the link from a board or layer.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('Expected an HTTP or HTTPS Sheet link.');
  // Accept older /file/<id>/<pageId> references as well as editor query links.
  const legacy = url.pathname.match(/^\/file\/([^/]+)(?:\/([^/]+))?\/?$/);
  const fileId = url.searchParams.get('file') || (legacy && decodeURIComponent(legacy[1]));
  const pageId = url.searchParams.get('page') || (legacy?.[2] && decodeURIComponent(legacy[2]));
  if (!fileId || url.searchParams.getAll('file').length > 1) throw Error('Sheet link must identify exactly one file.');
  const nodeIds = [...new Set(url.searchParams.getAll('node'))];
  if (nodeIds.some(id => !id)) throw Error('Sheet link contains an empty layer ID.');
  return { fileId, ...(pageId ? { pageId } : {}), nodeIds };
}
