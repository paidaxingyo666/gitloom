/**
 * 变更文件树：提交窗口、日志改动面板、推送、搁置、冲突与补丁对话框共用。
 * 外部通过 useChangesTree() 得到的控制器读取选择与 diff 链。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { isMac, isWindows } from '@/platform';
import { useProject } from '@/state/project';
import { fileIcon } from '@/ui/Icon';
import type { SelectReason } from '@/ui/list/VirtualList';
import type { DragPayload } from '@/ui/tree/dnd';
import { Tree, EXPAND_LIMIT, type NodeAction, type NodeView, type TextFragment, type TreeHandle } from '@/ui/tree/Tree';
import { countNodes } from '@/ui/tree/treeModel';
import type { ChangesTreeController } from './controller';
import { nodeStates, toggleInclusion, type Inclusion } from './inclusion';
import { buildChangesTree, isDirectoryItem, isManyItems, itemsUnder, originOf, type ChangeItem, type ChangesGroup, type ChangesNode, type Grouping, type RepoLabel } from './model';
import { countText, statusColor } from './status';
import './changes.css';

export interface ChangesTreeProps {
  controller: ChangesTreeController;
  /** 没有分组的文件。与 groups 一样，引用变化即重建树，须 useMemo。 */
  items?: readonly ChangeItem[];
  groups?: readonly ChangesGroup[];
  /** 默认按目录与仓库分组（提交窗口默认只按仓库）。 */
  grouping?: Grouping;
  /** 缺省取当前项目的仓库。 */
  repos?: readonly RepoLabel[];

  /** 提供即显示复选框。 */
  inclusion?: Inclusion;
  /** included 为切换后的完整集合；items/include 为本次变化。 */
  onInclusionChange?: (included: Set<string>, change: { items: ChangeItem[]; include: boolean }) => void;
  /** 进一步限制哪些节点显示复选框（例如只有仓库节点）。引用须稳定。 */
  isCheckable?: (node: ChangesNode) => boolean;
  /** 部分提交的 “x of y changes”。 */
  partialInfo?: (item: ChangeItem) => { included: number; total: number } | undefined;

  onSelectionChange?: (items: ChangeItem[], reason: SelectReason) => void;
  /** 双击文件或在文件上按 Enter。 */
  onOpen?: (item: ChangeItem, via: 'mouse' | 'keyboard') => void;
  /** Enter 落在目录/分组上时：默认展开折叠；返回 true 表示已处理。 */
  onOpenBranch?: (node: ChangesNode) => boolean | void;
  /** 菜单由外部弹出；右键的节点已先被选中。 */
  onContextMenu?: (e: { x: number; y: number; node: ChangesNode | null }) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  /** 复制（Mod+C）得到的文本；缺省写入剪贴板，每行一个文件名。 */
  onCopy?: (text: string) => void;

  /** 行内操作，例如冲突文件的“合并”。引用须稳定。 */
  rowActions?: (node: ChangesNode) => readonly NodeAction[] | undefined;
  /** 追加在文件名之后的片段。引用须稳定。 */
  decorate?: (item: ChangeItem) => readonly TextFragment[] | undefined;
  /** 显示 +12 −3。IDEA 没有此项，默认关闭。 */
  showLineStats?: boolean;
  /** 仓库节点后显示当前分支（仅本地改动）。 */
  showBranches?: boolean;

  /** 拖出选中的文件。 */
  getDragPayload?: (items: ChangeItem[]) => DragPayload | null;
  /** 是否可放到某分组。 */
  canDrop?: (payload: DragPayload, group: ChangesGroup) => boolean;
  onDrop?: (payload: DragPayload, group: ChangesGroup) => void;
  /** 放在空白处或没有分组的文件上。 */
  canDropOutside?: (payload: DragPayload) => boolean;
  onDropOutside?: (payload: DragPayload) => void;

  empty?: ReactNode;
  multi?: boolean;
  autoFocus?: boolean;
  className?: string;
  ariaLabel?: string;
  dataAttrs?: Record<`data-${string}`, string | boolean | undefined>;
}

const DEFAULT_GROUPING: Grouping = { directory: true, repository: true };
const native = (p: string) => (isWindows ? p.replace(/\//g, '\\') : p);
/** 名称与灰色补充文字之间的间隔。 */
const GAP = '  ';

export function ChangesTree(p: ChangesTreeProps) {
  const { controller, items, groups, inclusion, isCheckable, partialInfo, rowActions, decorate, showLineStats, showBranches } = p;
  const grouping = p.grouping ?? DEFAULT_GROUPING;
  const projectRepos = useProject((s) => s.repos);
  const repos: readonly RepoLabel[] = p.repos ?? projectRepos;
  // 仓库信息会频繁刷新，只有名称或分支变化才重建树。
  const reposKey = repos.map((r) => `${r.root}\u0000${r.name}\u0000${showBranches ? (r.branch ?? '') : ''}`).join('\u0001');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableRepos = useMemo(() => repos, [reposKey]);

  const roots = useMemo(
    () => buildChangesTree({ items, groups, grouping: { directory: grouping.directory, repository: grouping.repository }, repos: stableRepos }),
    [items, groups, grouping.directory, grouping.repository, stableRepos],
  );
  useLayoutEffect(() => controller.setRoots(roots), [controller, roots]);

  const defaultExpanded = useMemo(() => {
    const big = countNodes(roots, EXPAND_LIMIT) > EXPAND_LIMIT;
    return (n: ChangesNode) => {
      if (n.type === 'group') {
        let d = controller.groupDefaults.get(n.id);
        if (d === undefined && n.fileCount + n.dirCount > 0) controller.groupDefaults.set(n.id, (d = n.group!.expandByDefault ?? true));
        return !!d && n.fileCount <= 10000;
      }
      return !big;
    };
  }, [roots, controller]);

  const stateOf = useMemo(() => (inclusion ? nodeStates(inclusion) : null), [inclusion]);
  const colors = useMemo(() => rootColors(stableRepos), [stableRepos]);

  const view = useCallback(
    (n: ChangesNode): NodeView => {
      const text: TextFragment[] = [];
      const check = stateOf && n.checkable && (n.item || n.children?.length) && (isCheckable?.(n) ?? true) ? { state: stateOf(n) } : null;
      const count = countText(n.fileCount, n.dirCount);
      const actions = rowActions?.(n);
      if (n.type === 'group') {
        const g = n.group!;
        text.push({ text: g.title.trim() || tr('<empty name>', '<空名称>'), main: true, bold: g.bold ?? (g.kind === 'activeChangelist' || g.kind === 'conflicts'), gray: g.gray });
        // 冲突分组只显示链接，不显示计数。
        if (g.kind !== 'conflicts' && count) text.push({ text: GAP + count, gray: true });
        if (isManyItems(g) && g.onBrowse) text.push({ text: GAP }, { text: tr('browse', '浏览'), onClick: g.onBrowse });
        if (g.link) text.push({ text: GAP }, { text: g.link.text, onClick: g.link.onClick, bold: g.kind === 'conflicts' });
        if (g.suffix) text.push({ text: (count ? ', ' : GAP) + g.suffix, gray: true });
        return { icon: g.icon, text, check, actions, tooltip: g.tooltip };
      }
      if (n.type === 'repo') {
        const branch = showBranches ? stableRepos.find((r) => r.root === n.root)?.branch : null;
        text.push({ text: n.label, main: true }, { text: GAP + count, gray: true });
        if (branch) text.push({ text: GAP }, { text: branch, className: 'cht-branch' });
        return { icon: <span className="cht-repo tr-icon" style={{ background: colors.get(n.root!) }} />, text, check, actions };
      }
      if (n.type === 'dir') {
        text.push({ text: native(n.label), main: true }, { text: GAP + count, gray: true });
        return { icon: 'folder', text, check, actions };
      }
      const item = n.item!;
      // 文件名里的换行会让一行显示成两行。
      text.push({ text: n.label.replace(/[\r\n]+/g, '␤'), main: true, color: statusColor(item.status) });
      const origin = originOf(item);
      if (origin) {
        const from = native(origin.from);
        text.push({
          text:
            GAP +
            (origin.kind === 'renamed'
              ? tr(`- renamed from ${from}`, `- 重命名自 ${from}`)
              : origin.kind === 'moved'
                ? tr(`- moved from ${from}`, `- 移动自 ${from}`)
                : tr(`- copied from ${from}`, `- 复制自 ${from}`)),
        });
      }
      if (n.parentPath) text.push({ text: GAP + native(n.parentPath), gray: true });
      if (isDirectoryItem(item)) text.push({ text: GAP + count, gray: true });
      const part = partialInfo?.(item);
      if (part && part.total > 0) text.push({ text: GAP + tr(`${part.included} of ${part.total} changes`, `${part.included}/${part.total} 处更改`), gray: true, italic: true });
      const extra = decorate?.(item);
      if (extra) text.push(...extra);
      return {
        icon: item.submodule ? 'submodule' : isDirectoryItem(item) ? 'folder' : fileIcon(item.path),
        text,
        check,
        actions,
        right: showLineStats && (item.additions !== undefined || item.deletions !== undefined) ? <LineStats additions={item.additions ?? 0} deletions={item.deletions ?? 0} /> : undefined,
      };
    },
    [stateOf, isCheckable, rowActions, decorate, partialInfo, showLineStats, showBranches, stableRepos, colors],
  );

  const latest = useRef(p);
  latest.current = p;
  const handleRef = useCallback(
    (h: TreeHandle<ChangesNode> | null) => {
      if (h) controller.tree = h;
      return () => {
        if (controller.tree === h) controller.tree = null;
      };
    },
    [controller],
  );

  const onToggle = (nodes: ChangesNode[]) => {
    const list = isCheckable ? nodes.filter(isCheckable) : nodes;
    const r = inclusion && toggleInclusion(list, inclusion);
    if (r) p.onInclusionChange?.(r.included, { items: r.items, include: r.include });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    p.onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (e.code === 'KeyC' && (isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey) {
      const nodes = controller.selectedNodes();
      if (!nodes.length) return;
      e.preventDefault();
      const text = nodes.map((n) => (n.type === 'dir' ? native(n.label) : n.label)).join('\n');
      if (p.onCopy) p.onCopy(text);
      else void navigator.clipboard?.writeText(text);
    }
  };

  // 选择可能因节点消失而变化，此时没有鼠标键盘事件；由订阅者（useSelectedItems）自行感知。
  const onSelectionChange = (_n: ChangesNode[], reason: SelectReason) => p.onSelectionChange?.(controller.selectedItems(), reason);

  // 扁平且不分组时不为展开箭头留位置。
  const flat = !grouping.directory && !grouping.repository && roots.every((n) => !n.children);

  useEffect(() => {
    // 清理已不存在的选中节点，避免同名文件再次出现时被意外选中。
    const s = controller.state;
    if (!s.selected.size) return;
    const alive = new Set(controller.selectedNodes().map((n) => n.id));
    if (alive.size !== s.selected.size) s.select([...s.selected].filter((i) => alive.has(i)), s.lead, s.anchor);
  }, [roots, controller]);

  return (
    <Tree<ChangesNode>
      roots={roots}
      view={view}
      state={controller.state}
      defaultExpanded={defaultExpanded}
      onToggleCheck={inclusion ? onToggle : undefined}
      activateBranches={!!p.onOpenBranch}
      onActivate={(n, via) => {
        if (n.item) p.onOpen?.(n.item, via);
        else return via === 'keyboard' ? !!p.onOpenBranch?.(n) : false;
      }}
      onContextMenu={p.onContextMenu}
      onSelectionChange={onSelectionChange}
      onKeyDown={onKeyDown}
      getDragPayload={p.getDragPayload && ((nodes) => p.getDragPayload!(itemsUnder(nodes)))}
      resolveDrop={
        p.canDrop &&
        ((payload, node) => {
          const g = node?.group;
          return g && p.canDrop!(payload, g) ? (controller.roots.find((r) => r.group === g) ?? null) : null;
        })
      }
      onDrop={p.onDrop && ((payload, node) => p.onDrop!(payload, node.group!))}
      canDropOutside={p.canDropOutside && ((payload, node) => !node?.group && p.canDropOutside!(payload))}
      onDropOutside={p.onDropOutside}
      showRootHandles={!flat}
      empty={p.empty ?? tr('No changes', '没有更改')}
      multi={p.multi}
      autoFocus={p.autoFocus}
      className={p.className}
      ariaLabel={p.ariaLabel ?? tr('Changes tree', '更改树')}
      dataAttrs={p.dataAttrs}
      handleRef={handleRef}
    />
  );
}

export function LineStats({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="cht-stats">
      {additions > 0 && <span className="cht-add">+{additions}</span>}
      {deletions > 0 && <span className="cht-del">−{deletions}</span>}
    </span>
  );
}

const ROOT_COLORS = 14;

/** 仓库颜色：按名称排序后依次取调色板（VcsLogColorManagerFactory）。日志的根列用同一函数。 */
export function rootColors(repos: readonly RepoLabel[]): Map<Root, string> {
  const sorted = [...repos].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
  return new Map(sorted.map((r, i) => [r.root, `var(--root-color-${i % ROOT_COLORS}, var(--badge-bg))`]));
}


