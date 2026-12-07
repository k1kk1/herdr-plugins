// Separate from annotation persistence. Snapshot strings are compared exactly;
// truncation or an unreadable diff must never be represented as a snapshot.
import { repoFileHash } from './store.js';
import { MAX_DIFF_LINES, MAX_LINE_LENGTH } from './diff.js';

export function queuePath(appHome, root) {
  if (typeof root !== 'string' || !root.startsWith('/') || root === '/') throw Error('absolute repository root required');
  return `${String(appHome).replace(/\/+$/, '')}/data/herdr-annotator/queue-${repoFileHash(root)}.json`;
}

export function validatePath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').some(p => !p || p === '.' || p === '..') || path.includes('\0')) throw Error('repository-relative file required');
  return path;
}

export function parseQueue(raw, root) {
  if (raw === null) return { version: 1, root, items: [] };
  let state;
  try { state = JSON.parse(raw); } catch { throw Error('queue data is corrupt'); }
  if (!state || state.version !== 1 || state.root !== root || !Array.isArray(state.items)) throw Error('queue data does not match repository');
  const paths = new Set();
  for (const item of state.items) {
    validatePath(item?.path);
    if (paths.has(item.path) || typeof item.snapshot !== 'string' || !item.snapshot || item.snapshot.length > 200000) throw Error('queue data is invalid');
    paths.add(item.path);
  }
  return state;
}

export function queueStatus(item, currentSnapshot) {
  if (currentSnapshot === null) return 'missing';
  if (typeof currentSnapshot !== 'string' || !currentSnapshot) return 'unavailable';
  return item.snapshot === currentSnapshot ? 'current' : 'changed';
}

export function verifyReviewedPatch(displayed, queued, current, mode = 'unified') {
  if (mode !== 'unified') throw Error('左右比較では全文表示を保証できません。Unified に切り替えてください');
  if (typeof displayed !== 'string' || !displayed || typeof queued !== 'string') throw Error('表示した差分を確認できません');
  const lines = displayed.replace(/\r?\n$/, '').split(/\r?\n/);
  const hunk = lines.findIndex(line => line.startsWith('@@'));
  if (hunk < 0 || lines.length - hunk > MAX_DIFF_LINES || lines.slice(hunk).some(line => line.length > MAX_LINE_LENGTH)) throw Error('表示が省略された差分は確認済みにできません');
  if (current === null) throw Error('差分が消滅しました。待ちに残します');
  if (displayed !== queued || displayed !== current) throw Error('差分が更新されました。待ちに残します');
  return true;
}

/** Only render a local queue when the live location still matches its repository context. */
export function queueContextIsCurrent(expected, current) {
  return Boolean(expected && current && expected.root && expected.root === current.root &&
    expected.locKey === current.locKey && expected.spaceId && expected.spaceId === current.spaceId &&
    current.machine === null && current.spaceMachine === null && current.active === true);
}

export function queueRemovalIntentMatches(intent, context, file, snapshot, generation) {
  return Boolean(intent && intent.file === file && intent.snapshot === snapshot &&
    intent.generation === generation && queueContextIsCurrent(intent.context, context));
}

/** Queue entries without a displayed diff are retained and cannot be navigated to. */
export function queueDisplayItems(items, files) {
  const paths = new Set((files ?? []).map(file => file.path));
  return (items ?? []).map(item => ({ path: item.path, available: paths.has(item.path) }));
}

/** Record an intent only: this never saves a queue or claims a diff was reviewed. */
export function stageQueueIntent(context, file, scope, files) {
  if (!queueContextIsCurrent(context, context)) throw Error('ローカルの対象を確認できません');
  validatePath(file);
  if (scope !== 'head') throw Error('HEAD 差分を選択してください');
  const entry = (files ?? []).find(item => item.path === file);
  if (!entry || entry.untracked) throw Error('追跡済みの差分を選択してください');
  return { context: { ...context }, file, scope };
}

export function queueIntentIsCurrent(intent, context, file, scope, files) {
  return Boolean(intent && queueContextIsCurrent(intent.context, context) &&
    intent.file === file && intent.scope === scope && scope === 'head' &&
    (files ?? []).some(item => item.path === file && !item.untracked));
}

export async function updateQueue({read, write, path, root, action, file, snapshot}) {
  validatePath(file);
  if (!['add', 'done', 'remove'].includes(action)) throw Error('invalid queue action');
  if (typeof snapshot !== 'string' || !snapshot || snapshot.length > 200000) throw Error('complete diff snapshot required');
  // Never reapply an action against a different version: a concurrent user may
  // have reviewed or re-added the same file after the caller saw it.
  const raw = await read(path);
  const state = parseQueue(raw, root);
  const found = state.items.find(item => item.path === file);
  if (action === 'add') {
    if (found && found.snapshot === snapshot) return { state, changed: false };
    if (found) throw Error('queued diff changed; review or remove it explicitly');
    state.items.push({ path: file, snapshot });
  } else {
    if (!found || found.snapshot !== snapshot) throw Error('queued diff changed or no longer exists');
    state.items = state.items.filter(item => item !== found);
  }
  await write(path, JSON.stringify(state), raw);
  return { state, changed: true };
}

// Obtain the exact patch again immediately before any mutation. Only textual,
// tracked HEAD changes are supported until binary and untracked identities can
// be checked without losing bytes or confusing staged and unstaged changes.
export async function currentQueueSnapshot({ exec, root, file, machine, localSpace }) {
  validatePath(file);
  if (machine !== null || localSpace !== true) throw Error('queue supports verified local spaces only');
  if (typeof root !== 'string' || !root.startsWith('/')) throw Error('repository root required');
  const args = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false', '--literal-pathspecs', 'diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', '--', file];
  // Herdr's installed guide specifies omitted `on` as this computer.
  const result = await exec('git', args, { cwd: root, timeout: 15000 });
  if (result.code !== 0 || typeof result.stdout !== 'string') throw Error('diff could not be read');
  if (!result.stdout) return null;
  if (result.stdout.includes('GIT binary patch') || result.stdout.includes('Binary files ')) throw Error('binary changes are unsupported');
  if (result.stdout.length > 200000) throw Error('diff is too large');
  return result.stdout;
}
