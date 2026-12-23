import { beforeEach, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
const openDialog = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ rpc, on: () => () => {}, toRpcError: (e: unknown) => e }));
vi.mock('@/state/dialogs', async (load) => ({ ...(await load<object>()), openDialog }));
vi.mock('@/state/notifications', () => ({ notify, notifyError: vi.fn(), removeNotification: vi.fn() }));
const { useProject } = await import('@/state/project');
const { useSettingsStore } = await import('@/state/settings');
const { restoreShelves } = await import('./shelfOps');
const { newChangelist } = await import('@/features/commit/changelists');

const project = (id: string) => useProject.setState({ project: { id, path: `/${id}`, name: id, roots: [`/${id}`] } as any });
const projectsOf = (cmd: string) => rpc.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1].project);

beforeEach(() => {
  vi.resetAllMocks();
  project('A');
  useSettingsStore.setState({ settings: { ui: {}, changes: {}, git: {} } as any });
});

it('逐个恢复搁置期间换了项目，其余仍发往原项目', async () => {
  rpc.mockImplementation(async (cmd: string) => (cmd === 'shelf.restore' && project('B'), cmd === 'shelf.list' ? [] : null));
  await restoreShelves([{ id: '1' }, { id: '2' }] as any);
  expect(projectsOf('shelf.restore')).toEqual(['A', 'A']);
});

it('新建变更列表的对话框打开期间换了项目，仍建在原项目', async () => {
  openDialog.mockImplementation(async () => (project('B'), { name: 'n', comment: '', active: false }));
  rpc.mockResolvedValue({ id: 'l' });
  await newChangelist();
  expect(projectsOf('changes.createList')).toEqual(['A']);
});
