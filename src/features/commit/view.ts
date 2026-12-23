/** 提交窗口两棵树的句柄，以及由树上选择派生的差异请求。 */
import { services, type DiffFile, type DiffRequest } from '@/services';
import type { ConflictFile, FileId, LocalChange } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { commitDiffFile, localDiffFile, stagedDiffFile, unstagedDiffFile, unversionedDiffFile } from '@/features/diff/request';
import { useChanges } from '@/state/changes';
import { closeEditor, useLayout } from '@/state/layout';
import { ChangesTreeController, type ChangeItem } from '@/ui/changes';
import { useAmend } from './amend';
import { dataOf, fileId, nameOf, stagingOn } from './common';

/** 组件卸载（切换标签、隐藏窗口）后仍保留展开与选择。 */
export const listTree = new ChangesTreeController();
export const stageTree = new ChangesTreeController();
export const tree = () => (stagingOn() ? stageTree : listTree);

const strip = (i: ChangeItem): LocalChange => {
  const { key: _k, data: _d, ...rest } = i;
  return rest;
};

function toDiffFile(i: ChangeItem): DiffFile | null {
  if (i.path.endsWith('/')) return null;
  const d = dataOf(i);
  switch (d.kind) {
    case 'unversioned':
    case 'ignored':
    case 'untracked':
      return unversionedDiffFile(fileId(i));
    case 'staged':
      return stagedDiffFile(i.root, strip(i));
    case 'unstaged':
      return unstagedDiffFile(i.root, strip(i));
    case 'amend': {
      const c = useAmend.getState().commit;
      return c && commitDiffFile(i.root, strip(i), c.hash, `${c.hash}^`);
    }
    default:
      return localDiffFile(strip(i), d.listId);
  }
}

const PREVIEW_KEY = 'commit.preview';

/** 当前选择对应的差异链；没有可比较的文件时为 null。 */
export function diffRequest(own: 'preview' | 'tab' = 'preview'): DiffRequest | null {
  const t = tree();
  const { items, index } = t.diffChain();
  const current = items[index];
  if (!current) return null;
  const files: DiffFile[] = [];
  const sources: ChangeItem[] = [];
  let at = 0;
  for (const i of items) {
    const f = toDiffFile(i);
    if (!f) continue;
    if (i === current) at = files.length;
    files.push(f);
    sources.push(i);
  }
  if (!files.length) return null;
  return {
    key: own === 'preview' ? PREVIEW_KEY : `commit.diff:${current.key ?? ''}`,
    title: nameOf(files[at].path),
    files,
    index: at,
    place: own === 'preview' ? 'commit' : 'default',
    preview: own === 'preview',
    // 差异中翻到别的文件时，树的选择跟着移动。
    onNavigate: own === 'preview' ? (n) => silently(() => t.selectItem(sources[n])) : undefined,
  };
}

let silent = false;
const silently = (fn: () => void) => {
  silent = true;
  try {
    fn();
  } finally {
    silent = false;
  }
};

export function showDiff(own: 'preview' | 'tab' = 'preview') {
  const r = diffRequest(own);
  if (r) services.openDiff(r);
}

export const previewTab = (s = useLayout.getState()) => s.editors.find((e) => e.props?.request?.key === PREVIEW_KEY || e.id.endsWith(PREVIEW_KEY));

/** 选择变化时更新已打开的预览。 */
export function updatePreview() {
  if (silent || !previewTab() || !hasService('updateDiffPreview')) return;
  const r = diffRequest();
  if (r) services.updateDiffPreview(r);
}

export function togglePreview() {
  const tab = previewTab();
  if (tab) void closeEditor(tab.id);
  else showDiff();
}

/** 单个文件直接进入三方合并，多个则显示冲突列表。 */
export const openMergeFor = (files: FileId[]) => services.resolveConflicts([...new Set(files.map((f) => f.root))], files.length === 1 ? { file: fileId(files[0]) } : undefined);
/** “解决”链接总是列出全部冲突，只有一个也不直接打开。 */
export const openConflicts = (files: readonly FileId[]) => services.resolveConflicts([...new Set(files.map((f) => f.root))]);
export const conflictOf = (f: FileId): ConflictFile | undefined => useChanges.getState().snapshot?.conflicts.find((c) => c.root === f.root && c.path === f.path);
