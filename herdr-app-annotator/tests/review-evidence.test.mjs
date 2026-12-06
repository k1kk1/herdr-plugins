import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewEvidence } from '../review-evidence.js';
const root = '/repo'; const id = 'a'.repeat(48);
const request = { id, repoRoot: root, surface: 'markdown', file: '/repo/plan.md' };
function state() {
  const locKey = JSON.stringify([root, null]);
  return { location: { cwd: root, on: null, spaceId: 's1' }, context: { locKey, scopeKey: `${locKey}|head`, on: null }, activeSpace: { id: 's1', active: true, machine: null }, repo: { root, isGitRepo: true, scope: 'head', error: null }, scope: 'head', surface: 'markdown', loading: false, error: null, mdLoading: false, mdLoadError: null, mdIsSample: false, mdDoc: {}, mdMachine: null, mdFilePath: request.file, files: [], diffLoading: false, diffError: null };
}
test('explicit handoff captures the verified local Markdown target', () => {
  const evidence = reviewEvidence(request, state());
  assert.equal(evidence.file, request.file); assert.equal(evidence.loaded, true); assert.equal(evidence.machine, null);
});
test('rejects remote, changed context, incomplete or wrong Markdown loads', () => {
  for (const patch of [
    { activeSpace: { id: 's1', active: true, machine: 'remote' } },
    { location: { cwd: root, on: 'remote', spaceId: 's1' } },
    { repo: { root: '/other', isGitRepo: true, scope: 'head' } },
    { mdLoading: true }, { mdLoadError: 'failed' }, { mdIsSample: true },
    { mdFilePath: '/repo/other.md' }, { mdMachine: 'remote' }, { surface: 'diff' }, { loading: true },
  ]) assert.throws(() => reviewEvidence(request, { ...state(), ...patch }));
});
test('diff requires matching successfully loaded selection and scope', () => {
  const req = { ...request, surface: 'diff', file: null }; const s = state();
  s.surface = 'diff'; s.selectedFile = 'a.js'; s.files = [{ path: 'a.js' }];
  s.diffLoadedKey = JSON.stringify([s.context.locKey, 'head', 'a.js']);
  assert.equal(reviewEvidence(req, s).surface, 'diff');
  assert.throws(() => reviewEvidence(req, { ...s, diffLoadedKey: null }));
  assert.throws(() => reviewEvidence(req, { ...s, diffError: 'unreadable' }));
  assert.throws(() => reviewEvidence(req, { ...s, repo: { ...s.repo, scope: 'staged' } }));
});
