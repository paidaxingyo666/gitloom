/** 两个标签页共用的界面部件：选中新条目、差异预览开关、右键菜单定位。 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { hasService } from '@/app/serviceUtil';
import { useTabActive } from '@/app/toolWindowContext';
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { notifyError } from '@/state/notifications';
import { useUiState } from '@/state/settings';
import { Splitter, openMenuAt, type MenuEntry, type ToolbarItem } from '@/ui';
import type { TreeHandle, TreeState } from '@/ui/tree';
import { followSelection, setSource, showDiff, type SavedSource } from './actions';
import { shelfNodeId, stashNodeId, useRenaming, type SavedNode } from './nodes';
import { Preview } from './Preview';
import { useReveal, useStashes } from './store';

export const menuAt = (at: { x: number; y: number }, items: MenuEntry[]) => openMenuAt({ left: at.x, right: at.x, top: at.y, bottom: at.y, width: 0, height: 0 } as DOMRect, items);

/** 新条目出现在树上后选中它。 */
export function useRevealed(roots: readonly SavedNode[], handle: RefObject<TreeHandle<SavedNode> | null>, kinds: readonly ('shelf' | 'stash')[]) {
  const target = useReveal((s) => s.target);
  const active = useTabActive();
  useEffect(() => {
    if (!target || !active || !kinds.includes(target.kind)) return;
    const stash = target.kind === 'stash' ? useStashes.getState().entries?.find((e) => e.hash === target.id) : undefined;
    const id = target.kind === 'shelf' ? shelfNodeId(target.id) : stash && stashNodeId(stash);
    if (!id || !handle.current?.selectNode(id, { focus: !!target.rename })) return;
    useReveal.setState({ target: null });
    if (target.rename) useRenaming.setState({ id: target.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, active, roots]);
}

/** 面板宽大于高时可在右侧内嵌预览；窄面板用编辑区的预览标签。 */
export function useWide(ref: RefObject<HTMLElement | null>): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => e.contentRect.height > 0 && setWide(e.contentRect.width > e.contentRect.height && e.contentRect.width > 700));
    o.observe(ref.current!);
    return () => o.disconnect();
  }, [ref]);
  return wide;
}

export function useSource(src: SavedSource) {
  const active = useTabActive();
  useEffect(() => (active ? setSource(src) : undefined), [active, src]);
}

export interface PreviewState {
  on: boolean;
  embedded: boolean;
  toggle: () => void;
}
export function usePreview(key: string, wide: boolean, src: SavedSource): PreviewState {
  const [on, setOn] = useUiState(key, false);
  return {
    on,
    embedded: on && wide,
    toggle: () => {
      setOn(!on);
      if (!on && !wide) void showDiff(undefined, 'preview', src);
    },
  };
}

export const previewButton = (p: PreviewState): ToolbarItem => ({ icon: 'previewDiffRight', text: tr('Preview Diff', '预览差异'), checked: p.on, disabled: !hasService('openDiff'), run: p.toggle });

/** token 随选择变化；内嵌预览与编辑区的预览标签都跟随它。 */
export function WithPreview({ src, state, token, storageKey, children }: { src: SavedSource; state: PreviewState; token: unknown; storageKey: string; children: ReactNode }) {
  const [req, setReq] = useState<DiffRequest | null>(null);
  const active = useTabActive();
  const first = useRef(true);
  useEffect(() => {
    if (!active) return;
    if (first.current) {
      first.current = false;
      if (!state.embedded) return;
    }
    let stale = false;
    // 连续按方向键时只处理停下来的那一项。
    const t = setTimeout(() => {
      if (!state.embedded) return void followSelection(src);
      src.request(undefined, 'preview').then(
        (r) => !stale && setReq(r),
        (e) => !stale && (setReq(null), notifyError(tr('Cannot Show Diff', '无法显示差异'), e)),
      );
    }, 80);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [src, token, active, state.embedded]);
  if (!state.embedded) return children;
  return <Splitter direction="horizontal" defaultSize={0.4} minFirst={260} minSecond={300} storageKey={storageKey} first={children} second={<Preview request={req} />} />;
}

/** 展开、折叠等按钮在两处相同。 */
export const treeButtons = (handle: RefObject<TreeHandle<SavedNode> | null>): ToolbarItem[] => [
  { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => handle.current?.expandAll() },
  { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => handle.current?.collapseAll() },
];

/** 树中选中的节点；节点已消失的不计。 */
export function selectedIn(roots: readonly SavedNode[], state: TreeState): SavedNode[] {
  if (!state.selected.size) return [];
  const out: SavedNode[] = [];
  const walk = (list: readonly SavedNode[]) =>
    list.forEach((n) => {
      if (state.selected.has(n.id)) out.push(n);
      if (n.children) walk(n.children);
    });
  walk(roots);
  return out;
}
