import { formatUnifiedReviewPrompt } from './formatter.js';

/** Never widen a single-comment send if the target has disappeared. */
export function formatCommentSend(annotations, id, context = {}) {
  const annotation = (annotations ?? []).find(item => item.id === id);
  return formatUnifiedReviewPrompt({ ...context, summary: '', annotations: annotation ? [annotation] : [], includeResolved: true });
}

/** Auto-prepare single-comment send only when the selected candidate matches repo, space, and is deliverable. */
export function canAutoPrepareSingleSend(candidates, selectedAgentAddress, activeSpaceId = null) {
  if (typeof selectedAgentAddress !== "string" || !selectedAgentAddress) return false;
  const target = (candidates ?? []).find((candidate) => candidate?.address === selectedAgentAddress);
  if (!target) return false;
  if (target.repoMatch !== "match") return false;
  if (target.deliverable !== true || target.status === "blocked") return false;
  if (activeSpaceId && target.space !== activeSpaceId) return false;
  return true;
}

