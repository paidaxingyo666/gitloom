import { beforeEach, expect, it, vi } from 'vitest';
import type { ChangesSnapshot } from '@/api/contract';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/api/client', async (load) => ({ ...(await load<object>()), rpc, on: () => () => {} }));

import { useChanges } from '@/state/changes';
import { useProject } from '@/state/project';
import { useSettingsStore } from '@/state/settings';
import { changeKey, setIncluded, useInclusion } from './inclusion';
import { flushDraft, initMessage, typeMessage, useCommitInfo, useMessage } from './message';

const change = (path: string) => ({ root: '/r', path, status: 'modified' as const });
const snap = (first: string, version = 1): ChangesSnapshot => ({
  version,
  changelists: [
    { id: 'one', name: 'Changes', comment: first, active: false, changes: [change('a')] },
    { id: 'two', name: 'Second', comment: 'second', active: true, changes: [change('b')] },
  ],
  unversioned: [],
  unversionedTotal: 0,
  ignored: [],
  conflicts: [],
});
const pick = (list: string, path: string) => setIncluded(new Set([changeKey(list, { root: '/r', path })]));
const edits = () => rpc.mock.calls.filter(([c]) => c === 'changes.editList').map(([, a]) => [a.id, a.comment]);

vi.stubGlobal('window', { addEventListener: () => {} });
initMessage();

beforeEach(() => {
  rpc.mockReset().mockResolvedValue({ messages: [], roots: [] });
  useSettingsStore.setState({ settings: { git: { stagingAreaEnabled: false }, changes: { changelistsEnabled: true }, commit: {}, ui: {} } as any });
  useProject.setState({ project: null });
  useProject.setState({ project: { id: 'p', path: '/r', roots: [] } as any });
  useInclusion.setState({ included: new Set(), partial: new Map() });
  useChanges.setState({ snapshot: snap('') });
  pick('one', 'a');
  useCommitInfo.setState({ info: { roots: [] } as any });
});

it('快照还没跟上时切走再切回，仍是刚写的草稿，也不会被旧内容覆盖', async () => {
  typeMessage('draft');
  pick('two', 'b');
  expect(useMessage.getState().text).toBe('second');
  pick('one', 'a');
  expect(useMessage.getState().text).toBe('draft');
  await flushDraft();
  expect(edits()).toEqual([['one', 'draft']]);
});

it('快照跟上之后，以别处改过的注释为准', () => {
  typeMessage('draft');
  pick('two', 'b');
  useChanges.setState({ snapshot: snap('draft', 2) });
  useChanges.setState({ snapshot: snap('changed elsewhere', 3) });
  pick('one', 'a');
  expect(useMessage.getState().text).toBe('changed elsewhere');
});

it('保存失败时不保留未存下的草稿标记，之后会重试', async () => {
  typeMessage('draft');
  rpc.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'io' }));
  await flushDraft();
  await flushDraft();
  expect(edits()).toEqual([['one', 'draft'], ['one', 'draft']]);
});
