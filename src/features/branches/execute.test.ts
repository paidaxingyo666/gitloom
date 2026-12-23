import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn());
const services = vi.hoisted(() => ({ resolveConflicts: vi.fn(), resolvePatchConflicts: vi.fn() }));
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, toRpcError: (e: unknown) => e }));
vi.mock('@/app/serviceUtil', () => ({ hasService: () => true }));
vi.mock('@/app/slots', () => ({ hasSlot: () => true, registerSlot: vi.fn() }));
vi.mock('@/services', () => ({ services, provide: vi.fn() }));
vi.mock('@/state/notifications', () => ({ notify, notifyError: vi.fn(), removeNotification: vi.fn() }));
vi.mock('@/state/tasks', () => ({ runTask: (_: string, fn: (id: string) => unknown) => fn('t') }));
vi.mock('@/ui', async (load) => ({ ...(await load<object>()), confirm }));
const { useProject } = await import('@/state/project');
const { rollbackCheckout, settle, settleRestoreConflicts } = await import('./execute');

const project = (id: string) => useProject.setState({ project: { id, path: `/${id}`, name: id, roots: [`/${id}`] } as any });
const shelved = { root: '/A', savedAs: 'shelf' as const, shelfId: 's1', files: ['x'] } as any;
const calls = (cmd: string) => rpc.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const said = () => notify.mock.calls.map(([n]) => `${n.title ?? ''}\n${n.content ?? ''}`).join('\n');

beforeEach(() => {
  vi.resetAllMocks();
  project('A');
});

it('只有暂存内容未恢复：说明保存在哪里并给出入口，不打开冲突窗口', async () => {
  await settleRestoreConflicts('A', [{ root: '/A', savedAs: 'shelf', indexOnly: true, files: ['x'] } as any]);
  expect(services.resolveConflicts).not.toHaveBeenCalled();
  expect(services.resolvePatchConflicts).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
  expect(said()).toMatch(/\(index\)/);
  expect(notify.mock.calls[0][0].actions).toHaveLength(1);
});

it('撤回取回的更改：失败可用同一快照重试，并列出保留的文件', async () => {
  let tries = 0;
  rpc.mockImplementation(async (cmd: string) => {
    if (cmd === 'shelf.unshelve') return { applied: 1, errors: [], conflicts: [{ root: '/A', path: 'x' }], snapshot: 'snap' };
    if (cmd === 'patch.rollback') {
      if (!tries++) throw { code: 'io', message: 'busy', details: { files: [{ root: '/A', path: 'x' }], skipped: [{ root: '/A', path: 'kept1' }] } };
      return { skipped: [{ root: '/A', path: 'kept2' }] };
    }
    throw new Error(cmd);
  });
  services.resolvePatchConflicts.mockImplementation(async (list: any[], _t: unknown, onResolved: (c: any, h: string) => void) => (onResolved(list[0], 'h'), 'rollback'));
  confirm.mockResolvedValue(true);
  await settleRestoreConflicts('A', [shelved]);
  expect(calls('patch.rollback')).toEqual(Array(2).fill({ project: 'A', snapshot: 'snap', written: [{ root: '/A', path: 'x', hash: 'h' }] }));
  expect(said()).toMatch(/kept1\nkept2/);
  expect(calls('shelf.markApplied')).toEqual([]);
});

it('处理期间换了项目，搁置仍从原项目取回', async () => {
  rpc.mockImplementation(async (cmd: string) => (cmd === 'shelf.unshelve' ? { applied: 1, errors: [], conflicts: [] } : null));
  services.resolveConflicts.mockImplementation(async () => (project('B'), true));
  const r = { succeeded: [], skipped: [], localChanges: [], untracked: [], unmerged: [], conflicts: ['/A'], restoreConflicts: [shelved], previous: [], errors: [] } as any;
  await settle(r, undefined, { operation: 'checkout', errorTitle: 'x' });
  expect(calls('shelf.unshelve')[0].project).toBe('A');
  expect(calls('shelf.markApplied')[0].project).toBe('A');
});

const stashed = { root: '/A', savedAs: 'stash' as const, hash: 'h', files: ['gen'] } as any;

it.each([0, 1])('贮藏取回受阻（未合并文件 %i 个）：只有真出现过冲突并解决后才说可以删除贮藏', async (conflictCount) => {
  rpc.mockImplementation(async (cmd: string) => (cmd === 'repo.info' ? { root: '/A', conflictCount } : null));
  services.resolveConflicts.mockResolvedValue(true);
  await settleRestoreConflicts('A', [stashed]);
  expect(services.resolveConflicts).toHaveBeenCalledTimes(conflictCount);
  if (conflictCount) expect(said()).toMatch(/You can drop it now|可以将其删除/);
  else {
    expect(said()).toMatch(/not restored|未恢复/);
    expect(said()).not.toMatch(/drop|删除|unresolved|未解决/);
  }
});

it('回滚被未跟踪文件挡住：不报成功，列出没有回滚的仓库与文件', async () => {
  const none = { succeeded: [], skipped: [], localChanges: [], untracked: [], unmerged: [], conflicts: [], restoreConflicts: [], previous: [], errors: [] };
  rpc.mockImplementation(async (cmd: string) => (cmd === 'branch.rollbackCheckout' ? { ...none, succeeded: ['/B'], untracked: [{ root: '/A', files: ['f'] }] } : []));
  await rollbackCheckout({ ...none, succeeded: ['/A', '/B'], previous: [{ root: '/A', branch: 'main', hash: 'h' }, { root: '/B', branch: 'main', hash: 'h' }] } as any);
  expect(said()).not.toMatch(/Rollback successful|回滚成功/);
  expect(notify.mock.calls[0][0].type).toBe('error');
  expect(said()).toMatch(/\/A[\s\S]*\nf$/);
  expect(said()).not.toMatch(/\/B/);
});

it('取回搁置后暂存区没有更新：内容算已恢复，但要说明', async () => {
  rpc.mockImplementation(async (cmd: string) => (cmd === 'shelf.unshelve' ? { applied: 1, errors: [{ root: '/A', message: 'x', reason: 'index', files: ['f'] }], conflicts: [] } : null));
  await settleRestoreConflicts('A', [shelved]);
  expect(calls('shelf.markApplied')).toHaveLength(1);
  expect(said()).toMatch(/not fully restored|未完全恢复/);
  expect(said()).toMatch(/\(index\)/);
});
