/** 搁置与贮藏标签页的动作：工具栏、右键菜单与快捷键共用。作用于当前显示的标签页。 */
import { registerActions, type Action, type Shortcut } from '@/actions/registry';
import type { FileId, StashEntry } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { notifyError } from '@/state/notifications';
import { tr } from '@/i18n';
import { services, type DiffRequest } from '@/services';
import { useProject } from '@/state/project';
import type { MenuEntry } from '@/ui';
import type { CompareMode, OpenMode } from './diff';
import { useRenaming } from './nodes';
import { copyShelfAsPatch, deleteShelves, importPatches, removeApplied, restoreShelves, unshelveAll, type ShelfSelection } from './shelfOps';
import { applyStash, clearStashes, dropStash, repoName, unstashAs } from './stashOps';

export interface SavedSource {
  shelves(): ShelfSelection[];
  /** 恰好选中一份贮藏时有效。 */
  stash(): StashEntry | null;
  hasDiff(): boolean;
  /** 选中了具体文件（与本地比较、编辑源文件需要）。 */
  file(): FileId | null;
  /** mode 缺省时按标签页的约定：搁置与基准比较，贮藏与本地比较。 */
  request(mode: CompareMode | undefined, open: OpenMode): Promise<DiffRequest | null>;
}

let source: SavedSource | null = null;
/** 标签页显示时登记自己；返回注销函数。 */
export function setSource(s: SavedSource) {
  source = s;
  return () => {
    if (source === s) source = null;
  };
}

export async function showDiff(mode?: CompareMode, open: OpenMode = 'preview', from = source) {
  try {
    const r = await from?.request(mode, open);
    if (r) services.openDiff(r);
  } catch (e) {
    notifyError(tr('Cannot Show Diff', '无法显示差异'), e);
  }
}

/** 预览标签已打开时让它跟随选择。 */
export async function followSelection(from: SavedSource) {
  if (!hasService('updateDiffPreview')) return;
  try {
    const r = await from.request(undefined, 'preview');
    if (r) services.updateDiffPreview(r);
  } catch {
    // 预览只是跟随选择；主动查看差异时会报告同样的错误。
  }
}

export async function openUnshelve(sel: readonly ShelfSelection[]) {
  if (!sel.length) return;
  if (sel.length === 1) return void (await import('./ApplyPatchDialog')).openUnshelveDialog(sel[0]);
  await (await import('./UnshelveManyDialog')).unshelveMany(sel);
}

export async function createShelfPatch(sel: ShelfSelection) {
  const { createPatchFrom } = await import('./CreatePatchDialog');
  await createPatchFrom({ kind: 'shelf', ...sel }, sel.list.description);
}

const shelves = () => source?.shelves() ?? [];
const live = (s = shelves()) => s.length > 0 && s.every((x) => !x.list.deleted);
const stash = () => source?.stash() ?? null;
const canDiff = () => hasService('openDiff') && !!source?.hasDiff();

const def = (id: string, en: string, zh: string, run: () => unknown, o: Partial<Action> & { shortcut?: Shortcut } = {}): Action => ({ id, context: 'shelf', hidden: true, text: () => tr(en, zh), run: async () => void (await run()), ...o });
const DEL: Shortcut = { mac: ['Delete', 'Backspace', 'Mod+Backspace'], win: 'Delete' };

export function registerSavedActions() {
  registerActions(
    def('shelf.unshelveSilently', 'Unshelve Silently', '静默取消搁置', () => unshelveAll(shelves(), removeApplied()), { icon: 'unshelve', shortcut: { mac: 'Mod+Alt+U', win: 'Ctrl+Alt+U' }, isEnabled: live }),
    def('shelf.unshelve', 'Unshelve…', '取消搁置…', () => openUnshelve(shelves()), { icon: 'unshelve', shortcut: { mac: 'Mod+Shift+U', win: 'Ctrl+Shift+U' }, isEnabled: live }),
    def('shelf.restore', 'Restore', '恢复', () => restoreShelves(shelves().filter((s) => s.list.recycled || s.list.deleted).map((s) => s.list)), { isEnabled: () => shelves().some((s) => s.list.recycled || s.list.deleted) }),
    def('shelf.showDiff', 'Show Diff', '显示差异', () => showDiff(), { icon: 'diff', shortcut: { mac: 'Mod+D', win: 'Ctrl+D' }, isEnabled: canDiff }),
    def('shelf.showDiffNewTab', 'Show Diff in a New Tab', '在新标签页中显示差异', () => showDiff(undefined, 'tab'), { isEnabled: canDiff }),
    def('shelf.compareLocal', 'Compare with Local', '与本地比较', () => showDiff('local', 'tab'), { icon: 'diff', isEnabled: canDiff }),
    def('shelf.createPatch', 'Create Patch…', '创建补丁…', () => createShelfPatch(shelves()[0]), { icon: 'patch', isEnabled: () => shelves().length === 1 }),
    def('shelf.copyPatch', 'Copy as Patch to Clipboard', '作为补丁复制到剪贴板', () => copyShelfAsPatch(shelves()[0]), { isEnabled: () => shelves().length === 1 && hasService('copyToClipboard') }),
    def('shelf.rename', 'Rename…', '重命名…', () => useRenaming.setState({ id: shelves()[0].list.id }), { shortcut: { mac: ['Shift+F6', 'F2'], win: ['Shift+F6', 'F2'] }, isEnabled: () => shelves().length === 1 && !shelves()[0].files }),
    def('shelf.delete', 'Delete', '删除', () => (stash() ? dropStash(stash()!) : deleteShelves(shelves())), { icon: 'delete', shortcut: DEL, isEnabled: () => shelves().length > 0 || !!stash() }),
    def('shelf.editSource', 'Edit Source', '编辑源文件', () => services.editSource(source!.file()!), { icon: 'edit', shortcut: { mac: ['F4', 'Mod+Down'], win: 'F4' }, isEnabled: () => !!source?.file() && hasService('editSource') }),
    def('stash.pop', 'Pop', '弹出', () => popSelected(), { isEnabled: canApply }),
    def('stash.apply', 'Apply', '应用', () => applySelected(), { shortcut: { mac: 'Mod+Enter', win: 'Ctrl+Enter' }, isEnabled: canApply }),
    def('stash.unstashAs', 'Unstash…', '取消贮藏…', () => unstashAs(stash()!), { isEnabled: () => !!stash() }),
    def('stash.drop', 'Drop', '删除', () => dropStash(stash()!), { isEnabled: () => !!stash() }),
    // 文件区焦点中的差异与编辑；不含删除，免得误删整份贮藏。
    def('shelf.files.showDiff', 'Show Diff', '显示差异', () => showDiff(), { context: 'shelf.files', icon: 'diff', shortcut: { mac: 'Mod+D', win: 'Ctrl+D' }, isEnabled: canDiff }),
    def('shelf.files.editSource', 'Edit Source', '编辑源文件', () => services.editSource(source!.file()!), { context: 'shelf.files', icon: 'edit', shortcut: { mac: ['F4', 'Mod+Down'], win: 'F4' }, isEnabled: () => !!source?.file() && hasService('editSource') }),
    // 以下出现在 Find Action 中，不依赖标签页。
    { id: 'shelf.importPatches', text: () => tr('Import Patches…', '导入补丁…'), icon: 'import', isEnabled: () => !!useProject.getState().project, run: () => importPatches('files') },
    { id: 'shelf.importPatchDir', text: () => tr('Import Patches from Directory…', '从目录导入补丁…'), isEnabled: () => !!useProject.getState().project, run: () => importPatches('directory') },
  );
}

export const canApply = () => !!stash() || live();

export async function applySelected() {
  const e = stash();
  if (e) await applyStash(e, { pop: false });
  else if (live()) await unshelveAll(shelves(), false);
}
export async function popSelected() {
  const e = stash();
  if (e) await applyStash(e, { pop: true });
  else if (live()) await unshelveAll(shelves(), true);
}

const importMenu = (): MenuEntry => ({
  text: tr('Import Patches…', '导入补丁…'),
  icon: 'import',
  submenu: [
    { text: tr('Files…', '文件…'), run: () => importPatches('files') },
    { text: tr('Directory…', '目录…'), run: () => importPatches('directory') },
  ],
});

export const shelfMenu = (combined: boolean): MenuEntry[] => [
  ...(combined ? (['stash.pop', 'stash.apply'] as MenuEntry[]) : []),
  'shelf.unshelve',
  'shelf.restore',
  ...(combined ? (['-'] as MenuEntry[]) : []),
  'shelf.showDiff',
  'shelf.showDiffNewTab',
  'shelf.compareLocal',
  'shelf.createPatch',
  'shelf.copyPatch',
  importMenu(),
  '-',
  'shelf.rename',
  'shelf.delete',
];

export function stashMenu(e: StashEntry): MenuEntry[] {
  const multi = useProject.getState().repos.length > 1;
  return [
    'stash.pop',
    'stash.apply',
    'stash.unstashAs',
    'stash.drop',
    { text: multi ? tr(`Clear Stashes in ${repoName(e.root)}`, `清空 ${repoName(e.root)} 中的贮藏`) : tr('Clear', '清空'), run: () => clearStashes(e.root) },
    '-',
    'shelf.showDiff',
    'shelf.showDiffNewTab',
    'shelf.compareLocal',
  ];
}

export { importMenu };
