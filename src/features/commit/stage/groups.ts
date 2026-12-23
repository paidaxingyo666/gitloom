/** 暂存区树的分组（规格 12.1）。 */
import type { ConflictFile, FileChange, FileStatus, Root, StageStatus } from '@/api/contract';
import { tr } from '@/i18n';
import type { ChangeItem, ChangesGroup } from '@/ui/changes';
import type { ItemData } from '../common';

export const STAGE_GROUP = { conflicts: 'stage.conflicts', staged: 'stage.staged', unstaged: 'stage.unstaged', untracked: 'stage.untracked', ignored: 'stage.ignored' };
export const MAX_IN_TREE = 1000;

/** 暂存与未暂存改动合并后相对 HEAD 的状态。 */
export const changeKind = (staged: FileChange, unstaged: FileChange): FileStatus =>
  unstaged.status === 'deleted' ? 'deleted' : staged.status === 'added' ? 'added' : staged.status === 'renamed' || unstaged.status === 'renamed' ? 'renamed' : 'modified';

export function conflictText(c: Pick<ConflictFile, 'ours' | 'theirs'>): string {
  const { ours, theirs } = c;
  if (ours === theirs) return ours === 'added' ? tr('both added', '双方均添加') : ours === 'deleted' ? tr('both deleted', '双方均删除') : tr('both modified', '双方均修改');
  if (ours === 'deleted') return tr('deleted by you', '由您删除');
  if (theirs === 'deleted') return tr('deleted by them', '由他们删除');
  return ours === 'added' ? tr('added by you', '由您添加') : tr('added by them', '由他们添加');
}

export function buildStageGroups(o: {
  statuses: readonly StageStatus[];
  ignored: readonly { root: Root; path: string }[] | null;
  onResolve: () => void;
  onBrowse: (kind: 'unversioned' | 'ignored') => void;
}): ChangesGroup[] {
  const { statuses } = o;
  if (!statuses.some((s) => s.staged.length || s.unstaged.length || s.untracked.length || s.conflicts.length)) return ignoredOnly(o);
  const item = (kind: ItemData['kind']) => (root: Root, c: FileChange): ChangeItem => ({ ...c, root, key: `${kind}\u0000${root}\u0000${c.path}`, data: { kind, listId: '' } satisfies ItemData });
  const all = (kind: ItemData['kind'], get: (s: StageStatus) => readonly FileChange[]) => statuses.flatMap((s) => get(s).map((c) => item(kind)(s.root, c)));
  const untrackedTotal = statuses.reduce((n, s) => n + (s.untrackedTotal ?? s.untracked.length), 0);
  const untracked = all('untracked', (s) => s.untracked.map((path) => ({ path, status: 'unversioned' as const })));
  const many = untrackedTotal > MAX_IN_TREE;
  const conflicts = statuses.flatMap((s) => s.conflicts.map((c) => item('conflict')(s.root, { path: c.path, status: 'conflict', submodule: c.submodule })));
  const groups: ChangesGroup[] = [];
  if (conflicts.length)
    groups.push({ id: STAGE_GROUP.conflicts, kind: 'conflicts', title: tr('Unmerged', '未合并'), items: conflicts, link: { text: tr('Resolve', '解决'), onClick: o.onResolve } });
  // 用 activeChangelist 只为得到粗体标题与靠前的次序。
  groups.push({ id: STAGE_GROUP.staged, kind: 'activeChangelist', title: tr('Staged', '已暂存'), items: all('staged', (s) => s.staged) });
  groups.push({ id: STAGE_GROUP.unstaged, kind: 'custom', bold: true, title: tr('Unstaged', '未暂存'), items: [...all('unstaged', (s) => s.unstaged), ...(many ? [] : untracked)], checkable: false });
  if (many) groups.push({ id: STAGE_GROUP.untracked, kind: 'custom', bold: true, title: tr('Untracked', '未跟踪'), items: untracked, total: untrackedTotal, checkable: false, onBrowse: () => o.onBrowse('unversioned') });
  return [...groups, ...ignoredOnly(o)];
}

function ignoredOnly({ ignored, onBrowse }: Parameters<typeof buildStageGroups>[0]): ChangesGroup[] {
  if (!ignored?.length) return [];
  return [
    {
      id: STAGE_GROUP.ignored,
      kind: 'ignored',
      bold: true,
      title: tr('Ignored', '已忽略'),
      items: ignored.map((f) => ({ root: f.root, path: f.path, status: 'ignored' as const, key: `ignored\u0000${f.root}\u0000${f.path}`, data: { kind: 'ignored', listId: '' } satisfies ItemData })),
      expandByDefault: false,
      onBrowse: () => onBrowse('ignored'),
    },
  ];
}
