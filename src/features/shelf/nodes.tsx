/** 搁置、贮藏树的节点与外观，两个标签页共用。 */
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import type { ShelvedChange, ShelvedList, StashEntry } from '@/api/contract';
import { formatDate, formatTime } from '@/features/log/format';
import { tr } from '@/i18n';
import { fileIcon, isIme } from '@/ui';
import { buildChangesTree, countText, isDirectoryItem, originOf, statusColor, type ChangesNode, type Grouping, type RepoLabel } from '@/ui/changes';
import type { NodeView, TextFragment } from '@/ui/tree';
import type { TreeNodeLike } from '@/ui/tree/treeModel';
import type { ShelfSelection } from './shelfOps';
import { renameShelf } from './shelfOps';

export interface SavedNode extends TreeNodeLike<SavedNode> {
  id: string;
  type: 'group' | 'repo' | 'stash' | 'shelf' | 'file';
  label: string;
  count?: number;
  root?: string;
  color?: string;
  stash?: StashEntry;
  /** 该贮藏来自仓库当前所在的分支。 */
  onCurrentBranch?: boolean;
  list?: ShelvedList;
  /** 搁置中的文件、目录或仓库。 */
  change?: ChangesNode;
  children?: SavedNode[];
}

export const shelfNodeId = (id: string) => `shelf:${id}`;
export const stashNodeId = (e: Pick<StashEntry, 'root' | 'hash'>) => `stash:${e.root}\u0000${e.hash}`;

export function shelfNode(list: ShelvedList, files?: { grouping: Grouping; repos: readonly RepoLabel[] }): SavedNode {
  const id = shelfNodeId(list.id);
  const wrap = (n: ChangesNode): SavedNode => ({ id: `${id}/${n.id}`, type: 'file', label: n.label, list, change: n, children: n.children?.map(wrap) });
  return {
    id,
    type: 'shelf',
    label: list.description,
    list,
    // 文件的 data 指回原始改动，选中后据此执行操作。
    children: files && buildChangesTree({ items: list.changes.map((c) => ({ ...c, data: c })), grouping: files.grouping, repos: files.repos }).map(wrap),
  };
}

function changesUnder(n: ChangesNode, out: ShelvedChange[]) {
  if (n.item) out.push(n.item.data as ShelvedChange);
  n.children?.forEach((c) => changesUnder(c, out));
}

/** 选中的搁置；同时选中整份与其中文件时按整份处理。 */
export function shelvesOf(nodes: readonly SavedNode[]): ShelfSelection[] {
  const whole = new Set(nodes.filter((n) => n.type === 'shelf').map((n) => n.list!.id));
  const out = new Map<string, { list: ShelvedList; files?: Set<ShelvedChange> }>();
  for (const n of nodes) {
    const list = n.list;
    if (!list) continue;
    if (whole.has(list.id)) out.set(list.id, { list });
    else {
      const e = out.get(list.id) ?? { list, files: new Set<ShelvedChange>() };
      const picked: ShelvedChange[] = [];
      changesUnder(n.change!, picked);
      picked.forEach((c) => e.files!.add(c));
      out.set(list.id, e);
    }
  }
  return [...out.values()].map(({ list, files }) => (files && files.size < list.changes.length ? { list, files: [...files] } : { list }));
}

/** 正在行内重命名的搁置。 */
export const useRenaming = create<{ id: string | null }>(() => ({ id: null }));

function RenameField({ list }: { list: ShelvedList }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    // 列表可能在本轮事件中把焦点交还给自己，等它结束后再聚焦。
    const t = requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.select();
    });
    return () => cancelAnimationFrame(t);
  }, []);
  const finish = (save: boolean, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    const tree = ref.current?.closest<HTMLElement>('.vl');
    const text = ref.current!.value;
    useRenaming.setState({ id: null });
    if (refocus) tree?.focus();
    if (save) void renameShelf(list, text);
  };
  return (
    <input
      ref={ref}
      className="shelf-rename selectable"
      data-no-select
      defaultValue={list.description}
      aria-label={tr('Rename', '重命名')}
      spellCheck={false}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={() => finish(true, false)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isIme(e.nativeEvent)) return;
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault();
          finish(e.key === 'Enter', true);
        }
      }}
    />
  );
}

const GAP = '  ';
const dateTime = (ms: number) => `${formatDate(ms)} ${formatTime(ms)}`;
const gray = (text: string): TextFragment => ({ text, gray: true });

function changeView(n: ChangesNode): NodeView {
  const count = countText(n.fileCount, n.dirCount);
  if (!n.item) return { icon: n.type === 'repo' ? 'localRepo' : 'folder', text: [{ text: n.label, main: true }, gray(GAP + count)] };
  const text: TextFragment[] = [{ text: n.label, main: true, color: statusColor(n.item.status) }];
  const from = originOf(n.item);
  if (from)
    text.push(
      gray(
        GAP +
          (from.kind === 'renamed' ? tr(`- renamed from ${from.from}`, `- 重命名自 ${from.from}`) : from.kind === 'moved' ? tr(`- moved from ${from.from}`, `- 移动自 ${from.from}`) : tr(`- copied from ${from.from}`, `- 复制自 ${from.from}`)),
      ),
    );
  if (n.parentPath) text.push(gray(GAP + n.parentPath));
  return { icon: n.item.submodule ? 'submodule' : isDirectoryItem(n.item) ? 'folder' : fileIcon(n.item.path), text };
}

export function nodeView(n: SavedNode, renaming: string | null): NodeView {
  if (n.type === 'group') return { text: [{ text: n.label, main: true }, gray(GAP + n.count)] };
  if (n.type === 'repo') return { icon: <span className="shelf-repo tr-icon" style={{ background: n.color }} />, text: [{ text: n.label, main: true }, gray(GAP + n.count)] };
  if (n.type === 'file') return changeView(n.change!);
  if (n.type === 'stash') {
    const e = n.stash!;
    return {
      icon: 'stash',
      text: [{ text: e.message || tr('<empty message>', '<空消息>'), main: true }, gray(GAP + dateTime(e.time))],
      right: e.branch ? (
        <span className="shelf-branch" data-current={n.onCurrentBranch || undefined}>
          <span className="ellipsis">{e.branch}</span>
        </span>
      ) : undefined,
      tooltip: tr(`stash@{${e.index}} created on ${formatDate(e.time)} at ${formatTime(e.time)}`, `stash@{${e.index}} 创建于 ${dateTime(e.time)}`),
    };
  }
  const l = n.list!;
  if (renaming === l.id) return { icon: <RenameField key={l.id} list={l} />, text: [], className: 'shelf-renaming' };
  const name = l.description.replace(/\s*\n\s*/g, ' ').trim();
  const faded = l.recycled || l.deleted;
  return {
    icon: 'shelve',
    text: [{ text: name || tr('<empty name>', '<空名称>'), main: true, gray: faded }, gray(`${GAP}${countText(l.changes.length, 0)}, ${dateTime(l.time)}`)],
    tooltip: l.description.includes('\n') ? l.description : undefined,
  };
}
