/**
 * 搁置与变更列表之间的拖放。
 *
 * 提交窗口的树接收搁置：
 *   canDrop={(p, group) => acceptsShelved(p)}
 *   onDrop={(p, group) => dropShelved(p, listOfGroup(group))}     // 空白处传 null：以搁置名新建列表
 * 提交窗口拖出改动时用 { kind: CHANGES_DRAG, data: ChangeItem[], label }，本功能的标签页负责接收。
 */
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { useChanges } from '@/state/changes';
import { notifyError } from '@/state/notifications';
import type { DragPayload } from '@/ui/tree/dnd';
import { filesText, freeName } from './logic';
import { shelfName, shelveDropped, unshelveAll, type ShelfSelection } from './shelfOps';
import { projectId } from './store';

export const SHELF_DRAG = 'shelf';
export const CHANGES_DRAG = 'changes';

export function shelfPayload(sel: ShelfSelection[]): DragPayload | null {
  if (!sel.length || sel.some((s) => s.list.deleted)) return null;
  const n = sel.reduce((sum, s) => sum + (s.files ?? s.list.changes).length, 0);
  return { kind: SHELF_DRAG, data: sel, label: `${tr('Unshelve Changes', '取消搁置更改')} · ${sel.length === 1 && !sel[0].files ? shelfName(sel[0].list) : filesText(n)}` };
}

export const acceptsShelved = (p: DragPayload) => p.kind === SHELF_DRAG;

/** 普通拖动从搁置中移除，按住复制键则保留。 */
export async function dropShelved(p: DragPayload, changelist: string | null): Promise<void> {
  const sel = p.data as ShelfSelection[];
  const project = projectId();
  try {
    if (changelist) return await unshelveAll(sel, !p.copy, changelist, project);
    for (const s of sel) {
      const taken = useChanges.getState().snapshot?.changelists.map((l) => l.name) ?? [];
      const { id } = await rpc('changes.createList', { project, name: freeName(s.list.description.split('\n')[0].trim() || tr('Unshelved changes', '取消搁置的更改'), taken) });
      await unshelveAll([s], !p.copy, id, project);
    }
  } catch (e) {
    notifyError(tr('Unshelve Changes', '取消搁置更改'), e);
  }
}

export const acceptsChanges = (p: DragPayload) => p.kind === CHANGES_DRAG && Array.isArray(p.data) && p.data.length > 0;
export const dropChanges = (p: DragPayload) => void shelveDropped(p.data, !!p.copy);
