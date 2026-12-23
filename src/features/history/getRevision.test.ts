import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, isTauri: false, toRpcError: (e: any) => ({ code: e.code ?? 'error', message: e.message }) }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/ui', () => ({ confirm }));
vi.mock('@/state/notifications', () => ({ notify: vi.fn(), notifyError: vi.fn() }));
vi.mock('@/state/tasks', () => ({ runTask: (_t: string, run: () => unknown) => run() }));
vi.mock('@/app/actions/git', () => ({ currentFile: () => null }));
const { useChanges } = await import('@/state/changes');
const { getRevision } = await import('./getRevision');

const file = { root: '/r', path: 'f' };
const snapshot = (x: object) => ({ version: 1, changelists: [], unversioned: [], unversionedTotal: 0, ignored: [], conflicts: [], ...x }) as any;
beforeEach(() => {
  rpc.mockReset().mockResolvedValue(null);
  confirm.mockReset().mockResolvedValue(false);
});

it('冲突文件中已手工解决的内容先确认再覆盖', async () => {
  useChanges.setState({ snapshot: snapshot({ conflicts: [{ ...file, ours: 'modified', theirs: 'modified' }] }) });
  expect(await getRevision(file, 'abc', 'f')).toBe(false);
  expect(confirm).toHaveBeenCalledOnce();
  expect(rpc).not.toHaveBeenCalled();
});

it('更改状态尚未载入时先确认', async () => {
  useChanges.setState({ snapshot: null });
  expect(await getRevision(file, 'abc', 'f')).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
});

it('没有本地改动时直接获取', async () => {
  useChanges.setState({ snapshot: snapshot({ conflicts: [{ root: '/r', path: 'other', ours: 'modified', theirs: 'modified' }] }) });
  expect(await getRevision(file, 'abc', 'f')).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(rpc).toHaveBeenCalledWith('history.get', { root: '/r', rev: 'abc', path: 'f', localPath: 'f', overwrite: false });
});

it('界面不知道的本地内容由后端发现，确认后才覆盖', async () => {
  useChanges.setState({ snapshot: snapshot({}) });
  rpc.mockImplementation(async (_: string, a: any) => {
    if (!a.overwrite) throw { code: 'wouldOverwrite', message: 'x' };
    return null;
  });
  expect(await getRevision(file, 'abc', 'f')).toBe(false);
  expect(rpc).toHaveBeenCalledTimes(1);
  confirm.mockResolvedValue(true);
  expect(await getRevision(file, 'abc', 'f')).toBe(true);
  expect(rpc).toHaveBeenLastCalledWith('history.get', expect.objectContaining({ overwrite: true }));
});
