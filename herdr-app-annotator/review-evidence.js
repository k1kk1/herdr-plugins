/** Capture only evidence observed at the explicit handoff click. */
export function reviewEvidence(request, state) {
  if (!request || !/^[a-f0-9]{48}$/.test(request.id ?? '') || !['diff', 'markdown'].includes(request.surface) || typeof request.repoRoot !== 'string') throw Error('レビュー依頼が不正です');
  const { location, context, repo, activeSpace } = state;
  if (!location || !context || !activeSpace || activeSpace.id !== location.spaceId || activeSpace.active !== true || activeSpace.machine !== null || location.on !== null || context.on !== null || context.locKey !== JSON.stringify([location.cwd, location.on])) throw Error('ローカルのレビュー対象を確認できません');
  if (state.loading || state.error || !repo?.isGitRepo || repo.error || repo.root !== request.repoRoot || repo.scope !== state.scope || context.scopeKey !== `${context.locKey}|${state.scope}`) throw Error('リポジトリの読込を確認できません');
  if (state.surface !== request.surface) throw Error('依頼されたレビュー画面を選択してください');
  if (request.surface === 'markdown') {
    if (!request.file || state.mdLoading || state.mdLoadError || state.mdIsSample || !state.mdDoc || state.mdMachine !== null || state.mdFilePath !== request.file) throw Error('依頼された Markdown の読込を確認できません');
  } else if (state.diffLoading || state.diffError || (state.files?.length > 0 && !state.selectedFile) || (state.selectedFile && (!state.files?.some(file => file.path === state.selectedFile) || state.diffLoadedKey !== JSON.stringify([context.locKey, state.scope, state.selectedFile])))) {
    throw Error('差分の読込を確認できません');
  }
  return { version: 1, requestId: request.id, repoRoot: repo.root, machine: null, spaceId: activeSpace.id, surface: state.surface, file: request.surface === 'markdown' ? state.mdFilePath : null, scope: state.scope, loaded: true };
}
