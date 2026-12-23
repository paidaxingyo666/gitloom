/** 提交右键菜单。 */
import { checkoutCommitMenu, commitRefsMenu } from '@/features/branches/branchMenu';
import { openCommitOnHosting } from '@/features/history/hosting';
import type { MenuEntry } from '@/ui';
import { COMMIT_ACTIONS, context } from './commitActions';
import { checkEdits } from './editCheck';

/** 先完成历史编辑检查再给出条目，禁用项才能带上原因。 */
export async function commitMenu(): Promise<MenuEntry[]> {
  const before = context();
  if (!before?.commits.length) return [];
  await checkEdits(before.commits);
  const c = context();
  if (!c?.commits.length) return [];
  const { one } = c;
  const item = (id: string): MenuEntry => ({ action: id, disabledReason: COMMIT_ACTIONS.find((a) => a.id === id)!.reason?.(c) ?? undefined });
  return [
    item('log.copyRevision'),
    item('log.createPatch'),
    item('log.cherryPick'),
    '-',
    ...(one ? checkoutCommitMenu(one.root, one.hash, one.refs) : []),
    item('log.browseRevision'),
    item('log.compareVersions'),
    item('log.compareLocal'),
    '-',
    item('log.reset'),
    item('log.revert'),
    item('log.undo'),
    '-',
    item('log.reword'),
    item('log.fixup'),
    item('log.squashInto'),
    item('log.drop'),
    item('log.squash'),
    item('log.rebaseFrom'),
    item('log.pushUpTo'),
    '-',
    ...(one ? commitRefsMenu(one.root, one.hash, one.refs) : []),
    item('log.newBranch'),
    item('log.newTag'),
    '-',
    item('log.goChild'),
    item('log.goParent'),
    '-',
    ...(one ? [openCommitOnHosting(one.root, one.hash)] : []),
  ];
}
