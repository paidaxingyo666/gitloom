/** 提交功能内部共用的小工具。 */
import type { Changelist, ChangesSnapshot, FileId, LocalChange, Settings } from '@/api/contract';
import { tr } from '@/i18n';
import { currentProject, useProject } from '@/state/project';
import { getSettings, useSettings } from '@/state/settings';
import type { ChangeItem } from '@/ui/changes';

const DEFAULT_NAMES = ['Changes', 'Default Changelist', 'Default'];
export const isDefaultName = (name: string) => DEFAULT_NAMES.includes(name);
/** 默认列表的名字存为英文，显示时跟随界面语言。 */
export const listTitle = (l: Pick<Changelist, 'name'>) => (l.name === 'Changes' ? tr('Changes', '更改') : l.name);

const lists = (s: Settings) => s.changes.changelistsEnabled && !s.git.stagingAreaEnabled;
export const changelistsOn = () => lists(getSettings());
export const useChangelistsOn = () => useSettings(lists);
export const stagingOn = () => getSettings().git.stagingAreaEnabled;

export const fileId = (f: FileId): FileId => ({ root: f.root, path: f.path });
export const projectId = () => currentProject().id;
export const isCurrentProject = (id: string) => useProject.getState().project?.id === id;

/** 去掉尾部分隔符后的目录或文件名。 */
export const nameOf = (path: string) => path.replace(/\/$/, '').split('/').pop()!;

/** 树节点携带的来源：所属 changelist 及原始改动。 */
export interface ItemData {
  listId: string;
  kind: 'change' | 'unversioned' | 'ignored' | 'conflict' | 'resolved' | 'amend' | 'staged' | 'unstaged' | 'untracked';
}
export const dataOf = (i: ChangeItem) => i.data as ItemData;
export const isChange = (i: ChangeItem) => dataOf(i).kind === 'change' || dataOf(i).kind === 'resolved';

export const activeList = (s: ChangesSnapshot | null) => s?.changelists.find((l) => l.active);
export const allChanges = (s: ChangesSnapshot | null): LocalChange[] => (s?.changelists ?? []).flatMap((l) => l.changes);

/** 单行显示的多行文字：换行显示为 ⏎，超长截断。 */
export function oneLine(text: string, max: number): string {
  const s = text.trim().replace(/\s*\n\s*/g, '⏎');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 依次尝试 `name`、`name-2`、`name-3`… */
export function uniqueName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) if (!taken.includes(`${name}-${i}`)) return `${name}-${i}`;
}

/** 窗口可能刚刚显示，等编辑器挂载。 */
export function focusMessage(tries = 20) {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>('.cmt-message .cm-content');
    if (el && el.offsetParent) el.focus();
    else if (tries) focusMessage(tries - 1);
  });
}
