const VALID_SCOPES = ['all', 'space', 'pane'];

/** Never infer missing pane/space identity: unknown means an empty filtered view. */
export function initialScope(focus, options = {}) {
  if (options?.panel) return focus?.space ? 'space' : 'all';
  return focus?.terminal ? 'pane' : focus?.space ? 'space' : 'all';
}

export function resolveInitialScope(focus, { panel = false, savedScope = null } = {}) {
  if (panel && VALID_SCOPES.includes(savedScope)) return savedScope;
  return initialScope(focus, { panel });
}
export function scopedRows(rows, scope, focus, terminalList = []) {
  if (scope === 'all') return rows;
  if (scope === 'space') return focus?.space ? rows.filter(r => r.live?.space === focus.space) : [];
  if (scope !== 'pane' || !focus?.terminal) return [];
  const parents = new Map(terminalList.map(t => [t.address, t.parent]));
  for (const row of rows) if (parents.get(row.address) == null && row.live?.parent) parents.set(row.address, row.live.parent);
  return rows.filter(row => {
    let address = row.address; const seen = new Set();
    while (address && !seen.has(address)) {
      if (address === focus.terminal) return true;
      seen.add(address); address = parents.get(address);
    }
    return false;
  });
}
export function waitingQueue(rows) { return rows.filter(row => row.group === 'needs_you'); }
