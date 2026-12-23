import type { FileStatus } from '@/api/contract';
import { tr } from '@/i18n';

/** 文件状态对应的颜色令牌。类型变化按修改着色，复制按新增着色。 */
const COLOR: Record<FileStatus, string> = {
  added: 'var(--vcs-added)',
  copied: 'var(--vcs-added)',
  modified: 'var(--vcs-modified)',
  typeChanged: 'var(--vcs-modified)',
  renamed: 'var(--vcs-renamed)',
  deleted: 'var(--vcs-deleted)',
  unversioned: 'var(--vcs-unversioned)',
  ignored: 'var(--vcs-ignored)',
  conflict: 'var(--vcs-conflict)',
};
export const statusColor = (s: FileStatus): string => COLOR[s];

export function statusText(s: FileStatus): string {
  switch (s) {
    case 'added': return tr('Added', '已新增');
    case 'copied': return tr('Copied', '已复制');
    case 'modified': return tr('Modified', '已修改');
    case 'typeChanged': return tr('Type changed', '类型已更改');
    case 'renamed': return tr('Renamed', '已重命名');
    case 'deleted': return tr('Deleted', '已删除');
    case 'unversioned': return tr('Unversioned', '未跟踪');
    case 'ignored': return tr('Ignored', '已忽略');
    case 'conflict': return tr('Merged with conflicts', '合并有冲突');
  }
}

/** 节点计数，如 “3 files”、“2 directories and 1 file”。 */
export function countText(files: number, dirs: number): string {
  if (!files && !dirs) return '';
  const f = tr(files === 0 ? 'No files' : files === 1 ? '1 file' : `${files} files`, `${files} 个文件`);
  if (!dirs) return f;
  const d = tr(dirs === 1 ? '1 directory' : `${dirs} directories`, `${dirs} 个目录`);
  return files ? tr(`${d} and ${f}`, `${d}和 ${f}`) : d;
}
