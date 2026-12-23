/** 文件类动作的作用对象：焦点在文件窗口时为树中选中项，否则为当前编辑器标签中的文件。 */
import { create } from 'zustand';
import type { FileId, LineRange } from '@/api/contract';
import { currentFile } from '@/app/actions/git';
import { useChanges } from '@/state/changes';
import { useLayout } from '@/state/layout';
import type { CodeEditorHandle } from '@/ui/editor';

export interface FileTarget {
  /** 至少一个；仓库根目录的 path 为空串。 */
  files: (FileId & { isDirectory?: boolean })[];
  /** 其中含有目录。 */
  directory: boolean;
  /** 只读查看的修订；缺省为工作区。 */
  rev?: string;
  /** 光标或选区所在的行。 */
  lines?: LineRange;
}

export interface OpenFile {
  handle: CodeEditorHandle | null;
  annotated: boolean;
  setAnnotated(on: boolean): void;
  /** 把选区内的改动块移到其他 changelist；没有可移动的块时缺省。 */
  moveLines?: () => (() => void) | null;
}
/** 已打开的文件标签，键为 EditorTab.id。 */
export const openFiles = new Map<string, OpenFile>();

/** 文件树的当前选择。 */
export const useTreeTarget = create<{ target: FileTarget | null }>(() => ({ target: null }));

let inFiles = false;
export function trackFocus() {
  document.addEventListener('focusin', (e) => {
    const el = e.target as Element;
    if (el.closest?.('[data-files-tree]')) inFiles = true;
    else if (el.closest?.('[data-tool-window], [data-editor-area]')) inFiles = false;
  });
}

export function selectedLines(h: CodeEditorHandle | null | undefined): LineRange | undefined {
  const l = h?.selectedLines()[0];
  return l && (l[0] === l[1] ? [l[0], l[0] + 1] : l);
}

export function activeOpenFile(): OpenFile | undefined {
  const id = useLayout.getState().activeEditor;
  return id ? openFiles.get(id) : undefined;
}

export function currentTarget(): FileTarget | null {
  const tree = useTreeTarget.getState().target;
  if (inFiles && tree && useLayout.getState().visible.files) return tree;
  const f = currentFile();
  if (!f) return null;
  const s = useLayout.getState();
  const rev = s.editors.find((e) => e.id === s.activeEditor)?.props.rev as string | undefined;
  return { files: [f], directory: false, rev, lines: selectedLines(activeOpenFile()?.handle) };
}

const within = (f: FileId, dir: FileId) => f.root === dir.root && (f.path === dir.path || (dir.path.endsWith('/') && f.path.startsWith(dir.path)) || f.path === dir.path.replace(/\/$/, ''));

export type VcsState = 'clean' | 'changed' | 'added' | 'deleted' | 'unversioned' | 'ignored' | 'conflict';

export function vcsState(f: FileId): VcsState {
  const s = useChanges.getState().snapshot;
  if (!s) return 'clean';
  // 冲突文件不在任何变更列表中。
  if (s.conflicts.some((c) => c.root === f.root && c.path === f.path)) return 'conflict';
  if (s.unversioned.some((u) => within(f, u))) return 'unversioned';
  if (s.ignored.some((u) => within(f, u))) return 'ignored';
  for (const l of s.changelists) for (const c of l.changes) if (c.root === f.root && c.path === f.path) return c.status === 'added' || c.status === 'deleted' ? c.status : 'changed';
  return 'clean';
}

/** 目标（含目录之下）的本地改动。 */
export function changesUnder(t: FileTarget) {
  const all = (useChanges.getState().snapshot?.changelists ?? []).flatMap((l) => l.changes.map((c) => ({ ...c, listId: l.id })));
  return all.filter((c) => t.files.some((f) => c.root === f.root && (f.path === '' || c.path === f.path || c.path.startsWith(`${f.path}/`))));
}
export function unversionedUnder(t: FileTarget): FileId[] {
  return (useChanges.getState().snapshot?.unversioned ?? []).filter((c) => t.files.some((f) => c.root === f.root && (f.path === '' || within(f, c) || c.path.startsWith(`${f.path}/`))));
}
