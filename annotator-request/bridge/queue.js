// Kept local to the bridge: installed mods cannot import another mod.
function hash(s, seed) { let h = seed >>> 0; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0; return h.toString(16).padStart(8, '0'); }
export function queuePath(home, root) {
  const base = root.replace(/\/+$/, '').split('/').pop() || 'repo';
  const slug = base.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'repo';
  return `${home.replace(/\/+$/, '')}/data/herdr-annotator/queue-${slug}-${hash(root,2166136261)}${hash(root,3735928559)}.json`;
}
export function validFile(file) { return typeof file === 'string' && !!file && !file.startsWith('/') && !file.includes('\0') && !file.split('/').some(p => !p || p === '.' || p === '..'); }
export async function enqueue({root, file, exec, read, write, home, valid}) {
  if (!validFile(file) || root === '/') throw Error('invalid target');
  const verify = () => { if (!valid()) throw Error('Space が変更されました'); };
  verify();
  const rev = await exec('git', ['--no-optional-locks','rev-parse','--show-toplevel'], {cwd:root,timeout:15000});
  if (rev.code !== 0 || rev.stdout.trim() !== root) throw Error('ローカル repo を確認できません');
  verify();
  const args = ['--no-optional-locks','-c','core.fsmonitor=false','-c','diff.autoRefreshIndex=false','--literal-pathspecs','diff','HEAD','--no-ext-diff','--no-textconv','--no-color','--binary','--',file];
  const diff = await exec('git', args, {cwd:root,timeout:15000});
  verify();
  if (diff.code !== 0 || typeof diff.stdout !== 'string' || !diff.stdout || diff.stdout.length > 200000 || diff.stdout.includes('GIT binary patch') || diff.stdout.includes('Binary files ')) throw Error('追跡済みテキスト差分を取得できません');
  const path = queuePath(home, root); const raw = await read(path); verify();
  let data; try { data = raw === null ? {version:1,root,items:[]} : JSON.parse(raw); } catch { throw Error('queue data is corrupt'); }
  if (!data || data.version !== 1 || data.root !== root || !Array.isArray(data.items)) throw Error('queue data is invalid');
  const seen = new Set();
  for (const item of data.items) { if (!validFile(item?.path) || seen.has(item.path) || typeof item.snapshot !== 'string' || !item.snapshot || item.snapshot.length > 200000) throw Error('queue data is invalid'); seen.add(item.path); }
  const previous = data.items.find(item => item.path === file);
  if (previous && previous.snapshot !== diff.stdout) throw Error('queued diff changed');
  if (!previous) { data.items.push({path:file,snapshot:diff.stdout}); verify(); await write(path, JSON.stringify(data), raw); }
  return {changed:!previous, file};
}
