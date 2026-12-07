export const HERDR_STRIP_ENV_VARS = ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'HERDR_SESSION', 'HERDR_TERMINAL', 'HERDR_APP_HOME', 'HERDR_CORE_SOCKET'];

export function buildEnvStrippedCommand(command, args = [], platform = 'macos') {
  const argList = Array.isArray(args) ? args.map(String) : [];
  if (platform === 'windows') {
    return { command, args: argList };
  }
  return { command: '/usr/bin/env', args: [...HERDR_STRIP_ENV_VARS.flatMap(v => ['-u', v]), command, ...argList] };
}

export function isSafeRelativeFile(file) {
  return typeof file === 'string' && file.length > 0 && !file.startsWith('/') && !file.includes('\0') && !file.split('/').some(x => !x || x === '.' || x === '..');
}

const safeAbsolute = p => typeof p === 'string' && p.startsWith('/') && !p.includes('\0') && !p.split('/').some(x => x === '..' || x === '.');

function parentDir(filePath) {
  const trimmed = filePath.length > 1 ? filePath.replace(/\/+$/, '') : filePath;
  if (!trimmed || trimmed === '/') return '/';
  const idx = trimmed.lastIndexOf('/');
  return idx > 0 ? trimmed.slice(0, idx) : '/';
}

export function resolveAnnotatorOpenTarget({ surface, repoRoot, selectedFile, selectedLine, mdFilePath, mdCanonicalFile, mdIsSample, isRemote }) {
  if (isRemote) return { ok: false, error: 'リモート Space ではローカルの VS Code / Finder を開けません' };
  if (surface === 'diff' && safeAbsolute(repoRoot)) {
    if (selectedFile) {
      if (!isSafeRelativeFile(selectedFile)) return { ok: false, error: 'ファイルパスが不正です' };
      return { ok: true, path: `${repoRoot.replace(/\/+$/, '')}/${selectedFile}`, isFile: true, line: Number.isInteger(selectedLine) && selectedLine > 0 ? selectedLine : null };
    }
    return { ok: true, path: repoRoot, isFile: false, line: null };
  }
  if (surface === 'markdown') {
    if (!mdIsSample) {
      if (safeAbsolute(mdFilePath)) return { ok: true, path: mdFilePath, isFile: true, line: null };
      if (safeAbsolute(mdCanonicalFile)) return { ok: true, path: mdCanonicalFile, isFile: true, line: null };
      if (isSafeRelativeFile(mdCanonicalFile) && safeAbsolute(repoRoot)) {
        return { ok: true, path: `${repoRoot.replace(/\/+$/, '')}/${mdCanonicalFile}`, isFile: true, line: null };
      }
      if (mdFilePath || mdCanonicalFile) return { ok: false, error: 'ファイルパスが不正です' };
      if (safeAbsolute(repoRoot)) return { ok: true, path: repoRoot, isFile: false, line: null };
    } else if (safeAbsolute(repoRoot)) {
      return { ok: true, path: repoRoot, isFile: false, line: null };
    }
  }
  return { ok: false, error: '開けるローカルファイルまたはフォルダがありません' };
}

/**
 * Classifies process execution failures into retryable missing/spawn errors
 * vs. non-retryable genuine non-zero exits.
 */
export function classifyExecFailure(err, result) {
  if (err) {
    return { reason: 'spawn_error', exitCode: null, stderr: String(err?.message ?? err), retryable: true };
  }
  if (result && result.code === 0) {
    return { reason: 'ok', exitCode: 0, stderr: '', retryable: false };
  }
  const exitCode = typeof result?.code === 'number' ? result.code : -1;
  const stderr = typeof result?.stderr === 'string' ? result.stderr.trim() : '';
  if (exitCode === 126 || exitCode === 127 || /no such file|not found|cannot find|unable to find application|\benoent\b/i.test(stderr)) {
    return { reason: 'missing_binary', exitCode, stderr, retryable: true };
  }
  return { reason: 'nonzero_exit', exitCode, stderr, retryable: false };
}

export async function openAnnotatorTargetInVsCode(target, { exec, platform = 'macos' }) {
  const args = target.isFile && Number.isInteger(target.line) && target.line > 0 ? ['-g', `${target.path}:${target.line}`] : [target.path];
  const candidates = [
    { command: 'code', args },
    { command: '/opt/homebrew/bin/code', args },
    { command: '/usr/local/bin/code', args },
  ];
  if (platform === 'macos') {
    candidates.push({ command: 'open', args: ['-a', 'Visual Studio Code', '--args', ...args] });
  }

  for (const candidate of candidates) {
    const wrapped = buildEnvStrippedCommand(candidate.command, candidate.args, platform);
    let result = null;
    let err = null;
    try {
      result = await exec(wrapped.command, wrapped.args);
    } catch (e) {
      err = e;
    }
    const failure = classifyExecFailure(err, result);
    if (failure.reason === 'ok') return;
    if (!failure.retryable) {
      throw new Error(failure.stderr || `VS Code の起動に失敗しました (exit ${failure.exitCode})`);
    }
  }
  throw new Error('VS Code が見つかりません（code CLI または Visual Studio Code.app をインストールしてください）');
}

export async function revealAnnotatorTargetInFinder(target, { exec, platform = 'macos' }) {
  const command = platform === 'macos' ? 'open' : 'xdg-open';
  const args = platform === 'macos'
    ? (target.isFile ? ['-R', target.path] : [target.path])
    : [target.isFile ? parentDir(target.path) : target.path];
  const wrapped = buildEnvStrippedCommand(command, args, platform);
  const result = await exec(wrapped.command, wrapped.args);
  if (!result || result.code !== 0) {
    const stderr = typeof result?.stderr === 'string' ? result.stderr.trim() : '';
    throw new Error(
      stderr ||
      (platform === 'macos'
        ? `Finder で表示できませんでした (exit ${result?.code ?? -1})`
        : `ファイルマネージャで表示できませんでした (exit ${result?.code ?? -1})`)
    );
  }
}
