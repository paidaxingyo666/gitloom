import { expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const dialogs = vi.hoisted(() => [] as ((v?: unknown) => void)[]);
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, toRpcError: (e: unknown) => e }));
vi.mock('@/state/dialogs', () => ({ openDialog: () => new Promise((r) => dialogs.push(r)) }));
vi.mock('./ConflictsDialog', () => ({ ConflictsDialog: {} }));
vi.mock('./conflict', () => ({ mergeConflict: vi.fn() }));
vi.mock('@/state/notifications', () => ({ notify: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }));
const { useProject } = await import('@/state/project');
const { resolveConflicts } = await import('./resolve');

it('窗口打开时相同的请求共用它；关闭后仍在核对结果时再次请求会重新打开', async () => {
  useProject.setState({ project: { id: 'A', path: '/A', name: 'A', roots: ['/A'] } as any });
  let slow: Promise<unknown> = Promise.resolve();
  rpc.mockImplementation(async (cmd: string) => (cmd === 'conflict.list' ? (await slow, [{ root: '/A', path: 'x' }]) : []));
  const first = resolveConflicts(['/A']);
  await vi.waitFor(() => expect(dialogs).toHaveLength(1));
  const same = resolveConflicts(['/A']);
  let release!: (v?: unknown) => void;
  slow = new Promise((r) => (release = r));
  dialogs[0]();
  await new Promise((r) => setTimeout(r));
  const again = resolveConflicts(['/A']);
  release();
  await Promise.all([first, same]);
  await vi.waitFor(() => expect(dialogs).toHaveLength(2));
  dialogs[1]();
  expect(await again).toBe(false);
  expect(dialogs).toHaveLength(2);
});
