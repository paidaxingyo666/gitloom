import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
const openDialog = vi.hoisted(() => vi.fn());
const git = vi.hoisted(() => ({ autoUpdateIfPushRejected: true, updateMethod: 'merge' }));
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, toRpcError: (e: unknown) => e }));
vi.mock('@/app/serviceUtil', () => ({ hasService: () => false, guardAction: (f: unknown) => f }));
vi.mock('@/state/notifications', () => ({ notify, notifyError: vi.fn(), removeNotification: vi.fn() }));
vi.mock('@/state/dialogs', () => ({ openDialog }));
vi.mock('@/state/settings', async (load) => ({ ...(await load<object>()), getSettings: () => ({ git, ui: {} }), patchSettings: vi.fn() }));
vi.mock('@/state/tasks', () => ({ runTask: (_: string, fn: (id: string) => unknown) => fn('t') }));
const { useProject } = await import('@/state/project');
const { repo } = await import('@/features/branches/testRepo');
const { executePush } = await import('./run');

const info = (id: string) => {
  const r = repo(id, { local: ['main'] });
  r.localBranches[0].tracking = { upstream: 'origin/main', remote: 'origin', ahead: 0, behind: 0, gone: false } as any;
  return r;
};
const enter = (id: string) => useProject.setState({ project: { id, path: `/p/${id}`, name: id, roots: [`/p/${id}`] } as any, repos: [info(id)] });
const calls = (cmd: string) => rpc.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const spec = { root: '/p/A', source: 'main', target: { remote: 'origin', branch: 'main' } } as any;
const rejected = { results: [{ root: '/p/A', source: 'main', target: spec.target, status: 'rejectedNoFf', canUpdate: true, commits: 0, pushedTags: [] }], output: '' };
const updated = { updated: [], upToDate: ['/p/A'], skipped: [], conflicts: [], errors: [], restoreConflicts: [] };

/** during：在哪条命令返回之前切到项目 B。 */
async function push(during?: string) {
  enter('A');
  rpc.mockImplementation(async (cmd: string, args: any) => {
    if (cmd === during && args?.project !== 'B') enter('B');
    if (cmd === 'sync.push') return calls('sync.push').length > 1 ? { results: [{ ...rejected.results[0], status: 'success' }], output: '' } : rejected;
    if (cmd === 'repo.list') return [info(args.project)];
    if (cmd === 'sync.update') return updated;
    if (cmd === 'sync.rebaseCheck') return { mergeCommits: [], published: [] };
    return null;
  });
  await executePush({ specs: [spec], force: false, tags: 'none', noVerify: false });
}

beforeEach(() => {
  vi.resetAllMocks();
  git.autoUpdateIfPushRejected = true;
});

it('推送被拒后只更新发起推送的项目中的仓库，然后重推', async () => {
  await push();
  expect(calls('sync.update')).toEqual([expect.objectContaining({ project: 'A', roots: ['/p/A'] })]);
  expect(calls('sync.push')).toHaveLength(2);
});

it.each(['sync.push', 'repo.list', 'sync.update'])('%s 期间换了项目：不更新另一个项目，也不重推', async (during) => {
  await push(during);
  expect(calls('sync.update').every((a) => a.project === 'A' && a.roots[0] === '/p/A')).toBe(true);
  expect(calls('sync.update')).toHaveLength(during === 'sync.update' ? 1 : 0);
  expect(calls('sync.push')).toHaveLength(1);
  expect(notify.mock.calls.some(([n]) => n.key === 'sync.push' && n.type === 'warning')).toBe(true);
});

it('未开启自动更新：换了项目就不再询问', async () => {
  git.autoUpdateIfPushRejected = false;
  await push('sync.push');
  expect(openDialog).not.toHaveBeenCalled();
  expect(calls('sync.rebaseCheck')).toEqual([]);
});
