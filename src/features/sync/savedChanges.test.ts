import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
const removeNotification = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, toRpcError: (e: unknown) => e }));
vi.mock('@/app/serviceUtil', () => ({ hasService: () => true, guardAction: (f: unknown) => f }));
vi.mock('@/app/slots', () => ({ hasSlot: () => true, registerSlot: vi.fn() }));
vi.mock('@/state/notifications', () => ({ notify, notifyError: vi.fn(), removeNotification }));
const { notifySavedChanges, savedChangesSettled } = await import('./savedChanges');

const keys = () => notify.mock.calls.map(([n]) => n.key);
beforeEach(() => vi.resetAllMocks());

it.each([
  ['stash', 1, 'sync.restoreConflicts.stash'],
  ['stash', 0, 'sync.notRestored.stash'],
  ['shelf', 0, 'sync.notRestored.shelf'],
])('%s 取回受阻且有 %i 个未合并文件时的提示', async (savedAs, conflictCount, key) => {
  rpc.mockResolvedValue({ conflictCount });
  await notifySavedChanges({ restoreConflicts: [{ root: '/A', savedAs, files: ['f'] } as any] }, 'update', '更新');
  expect(keys()).toEqual([key]);
});

it('查不到仓库状态时按未恢复处理', async () => {
  rpc.mockRejectedValue(new Error('x'));
  await notifySavedChanges({ restoreConflicts: [{ root: '/A', savedAs: 'stash', files: ['f'] } as any] }, 'update', '更新');
  expect(keys()).toEqual(['sync.notRestored.stash']);
});

it('等待中的仓库都处理完才收起“未恢复”，试过但放不回的一直保留', async () => {
  const wait = (root: string) => ({ root, savedAs: 'shelf' }) as any;
  await notifySavedChanges({ notRestored: [wait('/A'), wait('/B')], restoreConflicts: [] }, 'update', '更新');
  savedChangesSettled('/A');
  expect(removeNotification).not.toHaveBeenCalled();
  savedChangesSettled('/B');
  expect(removeNotification).toHaveBeenCalledWith('sync.notRestored.shelf');

  removeNotification.mockClear();
  await notifySavedChanges({ notRestored: [wait('/A')], restoreConflicts: [{ root: '/B', savedAs: 'shelf', files: [] } as any] }, 'update', '更新');
  savedChangesSettled('/A');
  savedChangesSettled('/B');
  expect(removeNotification).not.toHaveBeenCalled();
});
