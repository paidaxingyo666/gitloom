/** 激活提交窗口：按规则自动勾选、选中目标、聚焦消息框。 */
import type { FileId } from '@/api/contract';
import { setToolWindowVisible, useLayout } from '@/state/layout';
import { reloadChanges, useChanges } from '@/state/changes';
import { groupNodeId } from '@/ui/changes';
import { setAmend } from './amend';
import { isBusy } from './commitFlow';
import { activeList, allChanges, changelistsOn, focusMessage, stagingOn } from './common';
import { listGroupId } from './groups';
import { changeKey, includeForCommit, isIncluded, setIncluded, useInclusion } from './inclusion';
import { loadMessage, saveToHistory, useMessage } from './message';
import { listTree } from './view';

function reveal() {
  const snap = useChanges.getState().snapshot;
  if (!snap) return;
  const s = useInclusion.getState();
  const target = snap.changelists.find((l) => l.changes.some((c) => isIncluded(changeKey(l.id, c), s))) ?? activeList(snap);
  if (!target) return;
  if (changelistsOn() && target.changes.length && target.changes.every((c) => isIncluded(changeKey(target.id, c), s))) {
    const id = groupNodeId(listGroupId(target.id));
    listTree.state.setExpanded([id], true);
    listTree.selectNode(id);
    return;
  }
  const first = target.changes.find((c) => isIncluded(changeKey(target.id, c), s));
  if (first) listTree.selectItem({ ...first, key: changeKey(target.id, first) });
  else {
    const file = snap.unversioned.find((f) => isIncluded(changeKey('', f), s));
    if (file) listTree.selectItem({ ...file, key: changeKey('', file) });
  }
}

/** “Commit File…”：只勾选这些文件（或目录下的文件）。 */
function includeOnly(files: readonly FileId[]) {
  const snap = useChanges.getState().snapshot;
  if (!snap) return;
  const under = (f: FileId) => files.some((t) => t.root === f.root && (t.path === '' || t.path === f.path || f.path.startsWith(t.path.endsWith('/') ? t.path : `${t.path}/`)));
  const keys = new Set<string>();
  for (const l of snap.changelists) for (const c of l.changes) if (under(c)) keys.add(changeKey(l.id, c));
  for (const f of snap.unversioned) if (under(f)) keys.add(changeKey('', f));
  includeKeys(keys);
}

/** 替换勾选；已解决的冲突总是计入。 */
export function includeKeys(keys: ReadonlySet<string>) {
  const snap = useChanges.getState().snapshot;
  const resolved = new Set((snap?.resolved ?? []).map((f) => `${f.root}\u0000${f.path}`));
  const all = new Set(keys);
  for (const l of snap?.changelists ?? []) for (const c of l.changes) if (resolved.has(`${c.root}\u0000${c.path}`)) all.add(changeKey(l.id, c));
  setIncluded(all, (k) => all.has(k));
}

export async function openCommit(o: { message?: string; amend?: boolean; files?: FileId[] } = {}): Promise<void> {
  useLayout.setState({ commitTab: 'changes' });
  if (!useLayout.getState().visible.commit) setToolWindowVisible('commit', true);
  focusMessage();
  if (isBusy()) return;
  if (!stagingOn()) {
    if (!useChanges.getState().snapshot) await reloadChanges();
    if (o.files) includeOnly(o.files);
    else if (allChanges(useChanges.getState().snapshot).length) setIncluded(includeForCommit(useInclusion.getState(), useChanges.getState().snapshot!), () => true);
    requestAnimationFrame(reveal);
  }
  if (o.amend !== undefined) await setAmend(o.amend);
  if (o.message !== undefined) {
    const old = useMessage.getState().text;
    if (old.trim() && old !== o.message) void saveToHistory(old).catch(() => {});
    loadMessage({ text: o.message, disposable: false });
  }
}
