// Request-specific shared key and payload validation. No filesystem or network access.
import { validFile } from './queue.js';
export function validateRequest(r) {
  if (!r || typeof r !== 'object' || !/^[a-f0-9]{48}$/.test(r.id ?? '')) throw Error('invalid request id');
  if (typeof r.repoRoot !== 'string' || !r.repoRoot.startsWith('/')) throw Error('absolute repository path required');
  if (r.action != null && r.action !== 'enqueue') throw Error('invalid action');
  if (r.action === 'enqueue' && !validFile(r.queueFile)) throw Error('invalid queue file');
  if (!['diff', 'markdown'].includes(r.surface)) throw Error('invalid surface');
  if (r.surface === 'markdown' && (typeof r.file !== 'string' || !r.file.startsWith('/'))) throw Error('absolute markdown path required');
  if (!['popup', 'panel', 'right', 'down'].includes(r.presentation)) throw Error('invalid presentation');
  if (typeof r.resultPath !== 'string' || !r.resultPath.startsWith('/') || !r.resultPath.endsWith('/result.json')) throw Error('invalid result path');
  if (r.ackPath != null && (typeof r.ackPath !== 'string' || !r.ackPath.startsWith('/') || !r.ackPath.endsWith('/ack.json'))) throw Error('invalid ack path');
  if (r.bridgeAckPath != null && (typeof r.bridgeAckPath !== 'string' || !r.bridgeAckPath.startsWith('/') || !r.bridgeAckPath.endsWith('/bridge-ack.json'))) throw Error('invalid bridge ack path');
  return r;
}
export function requireLocalSpace(focus, spacesList) {
  if (!focus?.space || !Array.isArray(spacesList)) throw Error('フォーカス中のローカル Space を確認できません');
  const space = spacesList.find(item => item?.id === focus.space);
  if (!space || space.active !== true || space.machine !== null) throw Error('ローカル Space を選択してください');
  return space.id;
}
export const sharedKey = id => `herdr-annotator-request:${id}`;
export function resultEnvelope(request, payload) {
  if (!payload || payload.kind !== 'herdr.annotator.review_bundle' || payload.deliveryPolicy !== 'explicit_only' || payload.target?.repoRoot !== request.repoRoot || typeof payload.promptMarkdown !== 'string') throw Error('review bundle does not match the request');
  const e = payload.reviewEvidence;
  if (!e || e.version !== 1 || e.requestId !== request.id || e.repoRoot !== request.repoRoot || e.machine !== null || e.surface !== request.surface || e.loaded !== true || typeof e.spaceId !== 'string' || !e.spaceId || e.file !== (request.surface === 'markdown' ? request.file : null) || e.scope !== payload.target.scope) throw Error('review target cannot be verified');
  return { version: 1, requestId: request.id, outcome: 'reviewed', bundle: payload };
}
export function annotatorProps(r, options = {}) {
  const handoffSpaceId = typeof options?.handoffSpaceId === 'string' && options.handoffSpaceId
    ? options.handoffSpaceId
    : typeof options?.spaceId === 'string' && options.spaceId
      ? options.spaceId
      : null;
  return {
    cwd: r.repoRoot,
    repoRoot: r.repoRoot,
    surface: r.surface,
    ...(r.file ? { file: r.file } : {}),
    handoffSharedKey: sharedKey(r.id),
    handoffResultPath: r.resultPath,
    ...(handoffSpaceId ? { handoffSpaceId } : {}),
    handoffRequest: { id: r.id, repoRoot: r.repoRoot, surface: r.surface, file: r.file ?? null },
  };
}
