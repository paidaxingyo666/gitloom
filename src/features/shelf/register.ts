/** 登记搁置、贮藏与补丁功能。对话框按需载入。 */
import { registerActions } from '@/actions/registry';
import { hasSlot, registerSlot } from '@/app/slots';
import { changelistsOn } from '@/features/commit/common';
import { tr } from '@/i18n';
import { provide, services } from '@/services';
import { useChanges } from '@/state/changes';
import { hasService } from '@/app/serviceUtil';
import { useProject } from '@/state/project';
import { registerSavedActions } from './actions';
import ShelfTab from './ShelfTab';
import StashTab from './StashTab';
import { shelveSilently, showSaved } from './shelfOps';
import { stashSelected, stashSilently } from './stashOps';
import { initStores } from './store';
import type { CommitItem } from '@/api/contract';

registerSlot('shelfTab', ShelfTab);
registerSlot('stashTab', StashTab);

provide({
  shelve: async (items) => (await import('./ShelveDialog')).openShelveDialog(items),
  shelveSilently: (items, o) => shelveSilently(items, o?.keepLocal),
  openStashDialog: async (root) => (await import('./StashDialog')).openStashDialog(root),
  stashFiles: stashSelected,
  createPatch: async (source, name, o) => (await import('./CreatePatchDialog')).createPatchFrom(source, name, o),
  applyPatch: async (from, o) => (await import('./ApplyPatchDialog')).openApplyPatch(from, o),
});

const changed = () => (useChanges.getState().snapshot?.changelists ?? []).flatMap((l) => l.changes);
const hasChanges = () => changed().length > 0;
/** 没有树上的选择时，取提交窗口勾选的改动，再没有则取全部。 */
function targets(): CommitItem[] {
  const picked = hasService('includedItems') ? services.includedItems() : [];
  return picked.length ? picked : changed().map((c) => ({ root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) }));
}

registerSavedActions();
registerActions(
  { id: 'git.shelveSilently', text: () => tr('Shelve Silently', '静默搁置'), icon: 'shelve', shortcut: { mac: 'Mod+Shift+H', win: 'Ctrl+Shift+H' }, isEnabled: () => hasChanges() && changelistsOn(), run: () => shelveSilently(targets()) },
  { id: 'git.saveToShelf', text: () => tr('Save to Shelf', '保存到搁置'), isEnabled: () => hasChanges() && changelistsOn(), run: () => shelveSilently(targets(), true) },
  { id: 'git.stashSilently', text: () => tr('Stash Silently', '静默贮藏'), icon: 'stash', isEnabled: hasChanges, run: stashSilently },
  { id: 'git.showStash', text: () => tr('Show Git Stash', '显示 Git 贮藏'), isEnabled: () => !!useProject.getState().project && hasSlot('stashTab'), run: () => showSaved('stash') },
);

initStores();
// 即时分析剪贴板是少有人用的选项，延后载入对话框代码。
void import('./ApplyPatchDialog').then((m) => m.watchClipboard());
