/** 合并、变基与提交编辑流程中依赖后端返回值的判断。 */
import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
const notifyError = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn());
const openDialog = vi.hoisted(() => vi.fn());
const services = vi.hoisted(() => ({ resolveConflicts: vi.fn(), openCommit: vi.fn(), showUpdateResult: vi.fn() }));
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, toRpcError: (e: unknown) => e }));
vi.mock('@/app/serviceUtil', () => ({ hasService: (n: string) => n in services, guardAction: (f: unknown) => f }));
vi.mock('@/app/slots', () => ({ hasSlot: () => true, registerSlot: vi.fn() }));
vi.mock('@/services', () => ({ services, provide: vi.fn() }));
vi.mock('@/state/dialogs', () => ({ openDialog }));
vi.mock('@/state/notifications', () => ({ notify, notifyError, removeNotification: vi.fn() }));
vi.mock('@/state/settings', async (load) => ({ ...(await load<object>()), getSettings: () => ({ git: { runHooks: true, protectedBranches: [], saveChangesPolicy: 'shelve' }, changes: { changelistsEnabled: false }, ui: {} }) }));
vi.mock('@/state/tasks', () => ({ runTask: (_: string, fn: (id: string) => unknown) => fn('t') }));
vi.mock('@/ui', async (load) => ({ ...(await load<object>()), confirm }));
const { useProject } = await import('@/state/project');
const { useChanges } = await import('@/state/changes');
const { repo } = await import('../branches/testRepo');
const { reportRestore } = await import('./common');
const { commitChangesAction, undoCommit } = await import('./edit');
const { finishMergeOf, mergeBranch, openMergeDialog } = await import('./merge');
const { rebaseOnto } = await import('./rebase');

const A = '/p/A';
const B = '/p/B';
const none = { succeeded: [], skipped: [], localChanges: [], untracked: [], unmerged: [], conflicts: [], restoreConflicts: [], previous: [], errors: [], upToDate: [], fastForward: [], pendingCommit: [] };
const calls = (cmd: string) => rpc.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const said = () => notify.mock.calls.map(([n]) => `${n.title ?? ''}\n${n.content ?? ''}`).join('\n');
/** 各命令的返回值；函数按参数计算，抛出即失败。 */
function backend(replies: Record<string, unknown>) {
  rpc.mockImplementation(async (cmd: string, args: any) => {
    const r = replies[cmd];
    if (cmd === 'repo.list') return useProject.getState().repos;
    return typeof r === 'function' ? r(args) : (r ?? []);
  });
}
const open = (id: string, repos = [repo('A'), repo('B')]) => useProject.setState({ project: { id, path: `/${id}`, name: id, roots: repos.map((r) => r.root) } as any, repos, activeRoot: repos[0].root });

beforeEach(() => {
  vi.resetAllMocks();
  open('P');
  useChanges.setState({ snapshot: { version: 1, changelists: [], unversioned: [], unversionedTotal: 0, ignored: [], conflicts: [] } });
});

it.each([['stash', 0], ['stash', 1], ['shelf', 0]])('%s 取回受阻、未合并文件 %i 个：没有应用时说明未恢复，不当作冲突已解决', async (savedAs, conflictCount) => {
  backend({ 'repo.info': { conflictCount } });
  services.resolveConflicts.mockResolvedValue(true);
  await reportRestore('merge', '合并', [{ root: A, savedAs, files: ['f'] } as any]);
  expect(services.resolveConflicts).toHaveBeenCalledTimes(conflictCount);
  if (conflictCount) expect(notify).not.toHaveBeenCalled();
  else expect(said()).toMatch(/not restored|未恢复/);
});

// ── 合并 ──

it('多仓库合并后面的失败：回滚带上合并后的位置，由后端核对', async () => {
  backend({
    'merge.start': { ...none, succeeded: [A], errors: [{ root: B, message: 'boom' }], previous: [{ root: A, branch: 'main', hash: 'old' }] },
    'repo.info': { head: 'merged', branch: 'main', state: 'normal' },
    'rewrite.reset': { ...none, errors: [{ root: A, message: 'HEAD moved', reason: 'headChanged' }] },
  });
  confirm.mockResolvedValue('ok');
  await mergeBranch([A, B], 'topic');
  expect(calls('rewrite.reset')[0].items).toEqual([{ root: A, target: 'old', expectedHead: 'merged', expectedBranch: 'main' }]);
  expect(said()).not.toMatch(/Rollback successful|回滚成功/);
  expect(said()).toMatch(/already been changed|仓库已被更改/);
});

it('合并回滚被本地改动挡住：不报成功', async () => {
  backend({
    'merge.start': { ...none, succeeded: [A], errors: [{ root: B, message: 'boom' }], previous: [{ root: A, branch: 'main', hash: 'old' }] },
    'repo.info': { head: 'merged', branch: 'main', state: 'normal' },
    'rewrite.reset': { ...none, untracked: [{ root: A, files: ['f.txt'] }] },
  });
  confirm.mockResolvedValue('ok');
  await mergeBranch([A, B], 'topic');
  expect(said()).not.toMatch(/Rollback successful|回滚成功/);
  expect(said()).toMatch(/f\.txt/);
});

it('已有未解决的冲突：分支菜单合并说明原因，不报已是最新或成功', async () => {
  backend({ 'merge.start': { ...none, unmerged: [A] } });
  await mergeBranch([A], 'topic');
  expect(said()).toMatch(/unmerged files|未合并文件/);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
});

it('已有未解决的冲突：前面已合并的仓库询问是否回滚', async () => {
  backend({ 'merge.start': { ...none, succeeded: [A], unmerged: [B], previous: [{ root: A, branch: 'main', hash: 'old' }] }, 'repo.info': { head: 'merged', branch: 'main' } });
  confirm.mockResolvedValue(null);
  await mergeBranch([A, B], 'topic');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(said()).not.toMatch(/Merged topic|已将 topic/);
});

it('已有未解决的冲突：合并对话框同样说明原因', async () => {
  openDialog.mockResolvedValue({ root: A, ref: 'topic', options: [] });
  backend({ 'merge.start': { ...none, unmerged: [A] } });
  await openMergeDialog(A);
  expect(said()).toMatch(/unmerged files|未合并文件/);
  expect(services.showUpdateResult).not.toHaveBeenCalled();
});

it.each(['notification', 'continue'])('选了 --no-commit：从 %s 解决完冲突也不自动提交', async (entry) => {
  openDialog.mockResolvedValue({ root: A, ref: 'topic', options: ['--no-commit'] });
  backend({ 'merge.start': { ...none, conflicts: [A] }, 'repo.info': { state: 'merging', head: 'h' }, 'commit.prepare': { roots: [] }, 'stage.commit': { errors: [] } });
  services.resolveConflicts.mockResolvedValueOnce(false).mockResolvedValue(true);
  await openMergeDialog(A);
  expect(services.openCommit).not.toHaveBeenCalled();
  if (entry === 'continue') await finishMergeOf(A);
  else await notify.mock.calls[0][0].actions[0].run();
  expect(calls('stage.commit')).toEqual([]);
  expect(calls('rewrite.restoreSaved')).toEqual([]);
  expect(services.openCommit).toHaveBeenCalledTimes(1);
});

it('之后又正常合并：恢复自动提交', async () => {
  backend({ 'merge.start': { ...none, conflicts: [A] }, 'repo.info': { state: 'merging', head: 'h' }, 'commit.prepare': { roots: [] }, 'stage.commit': { errors: [] } });
  openDialog.mockResolvedValue({ root: A, ref: 'topic', options: ['--no-commit'] });
  services.resolveConflicts.mockResolvedValue(true);
  await openMergeDialog(A);
  await mergeBranch([A], 'topic');
  expect(calls('stage.commit')).toHaveLength(1);
});

it.each([true, false])('--squash 停在冲突处（解决：%s）：不影响之后其他途径开始的合并', async (resolved) => {
  let state = 'normal';
  openDialog.mockResolvedValue({ root: A, ref: 'topic', options: ['--squash'] });
  backend({ 'merge.start': { ...none, conflicts: [A] }, 'repo.info': () => ({ state, head: 'h' }), 'commit.prepare': { roots: [] }, 'stage.commit': { errors: [] } });
  services.resolveConflicts.mockResolvedValueOnce(resolved).mockResolvedValue(true);
  await openMergeDialog(A);
  expect(services.openCommit).toHaveBeenCalledTimes(resolved ? 1 : 0);
  expect(services.showUpdateResult).not.toHaveBeenCalled();
  state = 'merging';
  await finishMergeOf(A);
  expect(calls('stage.commit')).toHaveLength(1);
});

// ── 变基 ──

it('分支与标签同名：变基到分支的全名，提示仍用短名', async () => {
  open('P', [repo('A', { local: ['main', 'dup'], remote: ['origin/dup'], tags: ['dup', 'origin/dup'] })]);
  const ok = { kind: 'success', head: 'h2', previousHead: 'h1' };
  backend({ 'rebase.plan': {}, 'rebase.start': ok });
  await rebaseOnto([A], 'dup');
  await rebaseOnto([A], 'origin/dup');
  await rebaseOnto([A], 'main');
  expect(calls('rebase.start').map((a) => a.options.upstream)).toEqual(['refs/heads/dup', 'refs/remotes/origin/dup', 'main']);
  expect(calls('rebase.plan').map((a) => a.options.upstream)).toEqual(['refs/heads/dup', 'refs/remotes/origin/dup', 'main']);
  expect(said()).toMatch(/dup/);
  expect(said()).not.toMatch(/refs\//);
});

// ── 提交编辑 ──

const commit = { root: '/p/A', hash: 'a'.repeat(40), subject: 's' } as any;

it.each([true, false])('撤销提交期间换了项目（%s）：不改动另一个项目的提交消息', async (moved) => {
  backend({ 'rewrite.check': { blocked: null, pushed: false }, 'rewrite.undoCommit': () => (moved && open('Q'), { message: 'msg\n' }) });
  await undoCommit(commit);
  expect(said()).toMatch(/Undo commit successful|撤销提交成功/);
  expect(services.openCommit).toHaveBeenCalledTimes(moved ? 0 : 1);
});

const get = (...paths: string[]) => commitChangesAction('getFromRevision', A, 'b'.repeat(40), paths.map((path) => ({ path, status: 'modified' }) as any));
const snap = (o: object) => useChanges.setState({ snapshot: { ...useChanges.getState().snapshot!, ...o } });

it('从修订获取：未跟踪、忽略目录内与冲突文件都先确认，取消则不执行', async () => {
  snap({ unversioned: [{ root: A, path: 'u' }], ignored: [{ root: A, path: 'out/' }], conflicts: [{ root: A, path: 'c' }, { root: B, path: 'other' }] });
  backend({ 'rewrite.getFromRevision': null });
  await get('u', 'out/x', 'c', 'other');
  expect(confirm.mock.calls[0][0].message).toMatch(/\nu\nout\/x\nc$/);
  expect(calls('rewrite.getFromRevision')).toEqual([]);
});

it('从修订获取：后端发现会覆盖别处没有的内容时，经确认才重试', async () => {
  const refuse = (a: any) => {
    if (!a.overwrite) throw { code: 'wouldOverwrite', message: 'x', details: { files: ['f'] } };
    return null;
  };
  backend({ 'rewrite.getFromRevision': refuse });
  await get('f', 'g');
  expect(confirm.mock.calls[0][0].message).toMatch(/\nf$/);
  expect(calls('rewrite.getFromRevision')).toHaveLength(1);
  expect(notifyError).not.toHaveBeenCalled();
  confirm.mockResolvedValue('ok');
  await get('f', 'g');
  expect(calls('rewrite.getFromRevision').map((a) => !!a.overwrite)).toEqual([false, false, true]);
  expect(said()).toMatch(/2 files updated|2 个文件更新/);
});

it('从修订获取：已经确认过的文件不再问第二遍', async () => {
  snap({ unversioned: [{ root: A, path: 'f' }] });
  backend({ 'rewrite.getFromRevision': (a: any) => { if (!a.overwrite) throw { code: 'wouldOverwrite', message: 'x', details: { files: ['f'] } }; return null; } });
  confirm.mockResolvedValue('ok');
  await get('f');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(calls('rewrite.getFromRevision')).toHaveLength(2);
});

it('从修订获取：改动信息还没载入时，不能当作没有本地改动', async () => {
  useChanges.setState({ snapshot: null });
  backend({ 'changes.get': () => { throw { code: 'x', message: 'x' }; } });
  await get('f');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(calls('rewrite.getFromRevision')).toEqual([]);
});

it('操作已完成但没能归入变更列表：另行说明，不当作失败', async () => {
  const c = { root: A, hash: 'h1', subject: 's', parents: ['p'] } as any;
  backend({ 'log.details': [c], 'rewrite.applyChanges': { kind: 'success', changelistError: 'Unknown changelist' } });
  await commitChangesAction('cherryPick', A, 'h1', [{ path: 'f', status: 'modified' } as any]);
  expect(said()).toMatch(/not moved to the selected changelist|未能归入/);
  expect(said()).toMatch(/Selected changes applied|所选更改已应用/);
  expect(notifyError).not.toHaveBeenCalled();
});
