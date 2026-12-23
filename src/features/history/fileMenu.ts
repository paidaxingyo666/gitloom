/** 单个文件/目录的 Git 命令：主菜单、编辑器右键、文件树右键共用。 */
import { getAction, registerActions, shortcutText } from '@/actions/registry';
import type { Action, Shortcut } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { CommitItem, FileId } from '@/api/contract';
import { joinPath } from '@/app/paths';
import { hasService } from '@/app/serviceUtil';
import { localDiffFile } from '@/features/diff/request';
import { compareFiles } from '@/features/diff/temporary';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey } from '@/state/changes';
import { notifyError } from '@/state/notifications';
import { currentProject, getRepo, useProject } from '@/state/project';
import type { MenuEntry } from '@/ui';
import { documentText, openDocument } from './fileDocument';
import { fileName } from './format';
import { openFileOnHosting } from './hosting';
import { againstLocal, requestOf } from './requests';
import { headPath } from './revisions';
import { activeOpenFile, changesUnder, currentTarget, unversionedUnder, vcsState } from './target';
import type { FileTarget } from './target';

interface Command {
  id: string;
  text: (t: FileTarget) => string;
  icon?: string;
  shortcut?: Shortcut;
  visible?: (t: FileTarget) => boolean;
  enabled: (t: FileTarget) => boolean;
  checked?: (t: FileTarget) => boolean;
  run: (t: FileTarget) => unknown;
}

const one = (t: FileTarget) => t.files.length === 1;
const hasCommits = (t: FileTarget) => t.files.every((f) => !!getRepo(f.root)?.head);
/** 在 HEAD 中存在，因此有历史可看。 */
const versioned = (t: FileTarget) => hasCommits(t) && (!!t.rev || t.files.every((f) => !['unversioned', 'ignored', 'added'].includes(vcsState(f))));
const singleFile = (t: FileTarget) => one(t) && !t.directory;
const items = (t: FileTarget): CommitItem[] => changesUnder(t).map((c) => ({ root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) }));

/** 编辑中的内容先落盘，后端按磁盘内容计算。 */
export async function flush(t: FileTarget): Promise<boolean> {
  for (const f of t.files) if (documentText(f) !== null && !(await openDocument(f).save(true))) return false;
  return true;
}

export const COMMANDS: Command[] = [
  {
    id: 'file.commit',
    text: (t) => (t.files.length > 1 ? tr('Commit Files…', '提交文件…') : t.directory ? tr('Commit Directory…', '提交目录…') : tr('Commit File…', '提交文件…')),
    icon: 'commit',
    visible: (t) => !t.rev,
    enabled: (t) => hasService('openCommit') && (changesUnder(t).length > 0 || unversionedUnder(t).length > 0),
    run: async (t) => (await flush(t)) && services.openCommit({ files: t.files }),
  },
  {
    id: 'file.add',
    text: () => tr('Add', '添加'),
    icon: 'add',
    visible: (t) => !t.rev,
    enabled: (t) => unversionedUnder(t).length > 0,
    run: (t) => rpc('changes.addToVcs', { project: currentProject().id, files: unversionedUnder(t) }),
  },
  {
    id: 'file.ignore',
    text: () => tr('Add to .gitignore…', '添加到 .gitignore…'),
    // 目录总能加入忽略规则；文件只有未跟踪时才有意义。
    visible: (t) => !t.rev && t.files.some((f) => (f.isDirectory ? !!f.path : vcsState(f) === 'unversioned')),
    enabled: () => hasService('addToIgnore'),
    run: (t) => services.addToIgnore(t.files.filter((f) => !!f.path).map(({ isDirectory, ...f }) => (isDirectory && !f.path.endsWith('/') ? { ...f, path: `${f.path}/` } : f))),
  },
  {
    id: 'file.annotate',
    text: () => tr('Annotate with Git Blame', '使用 Git Blame 注解'),
    icon: 'annotate',
    enabled: (t) => singleFile(t) && versioned(t),
    checked: (t) => isActive(t) && !!activeOpenFile()?.annotated,
    run: (t) => {
      const open = isActive(t) ? activeOpenFile() : undefined;
      if (open) open.setAnnotated(!open.annotated);
      else services.annotate(t.files[0], t.rev, t.lines?.[0]);
    },
  },
  {
    id: 'file.showDiff',
    text: () => tr('Show Diff', '显示差异'),
    icon: 'diff',
    enabled: (t) => hasService('openDiff') && (t.rev ? singleFile(t) : t.directory || !one(t) ? changesUnder(t).length > 0 : versioned(t)),
    run: async (t) => {
      const [f] = t.files;
      if (t.rev) return services.openDiff(requestOf([againstLocal(f, t.rev, f.path, t.rev.length >= 40 ? t.rev.slice(0, 8) : t.rev)], 0, { line: t.lines?.[0] }));
      if (!(await flush(t))) return;
      const changed = changesUnder(t);
      if (changed.length) services.openDiff({ key: `local-diff:${fileKey(f)}`, title: (one(t) && fileName(f.path)) || tr('Changes', '更改'), files: changed.map((c) => localDiffFile(c, c.listId)), index: 0, line: t.lines?.[0] });
      else services.openDiff(requestOf([againstLocal(f, 'HEAD', headPath(f), 'HEAD')], 0, { line: t.lines?.[0] }));
    },
  },
  {
    id: 'file.compareWithRevision',
    text: () => tr('Compare with Revision…', '与修订比较…'),
    enabled: (t) => one(t) && !t.rev && versioned(t),
    run: async (t) => (await flush(t)) && services.compareWithRevision(t.files[0]),
  },
  {
    id: 'file.compareWithBranch',
    text: () => tr('Compare with Branch or Tag…', '与分支或标签比较…'),
    enabled: (t) => one(t) && !t.rev && hasCommits(t) && otherRefs(t.files[0].root),
    run: async (t) => (await flush(t)) && services.compareWithBranch(t.files[0]),
  },
  {
    id: 'file.showHistory',
    text: () => tr('Show History', '显示历史'),
    icon: 'history',
    enabled: versioned,
    run: (t) => {
      if (one(t)) return services.openFileHistory(t.files[0], { isDirectory: t.directory, startRev: t.rev });
      services.openLogTab({ roots: [...new Set(t.files.map((f) => f.root))], paths: t.files.map((f) => ({ root: f.root, path: f.path, isDirectory: !!f.isDirectory })) });
    },
  },
  {
    id: 'file.showHistoryForSelection',
    text: () => tr('Show History for Selection…', '显示选中内容的历史…'),
    enabled: (t) => singleFile(t) && !!t.lines && versioned(t),
    run: async (t) => (await flush(t)) && services.openSelectionHistory(t.files[0], t.lines!, t.rev),
  },
  {
    id: 'file.copyPath',
    text: () => tr('Copy Path', '复制路径'),
    shortcut: { mac: 'Mod+Shift+C', win: 'Ctrl+Shift+C' },
    enabled: () => true,
    run: (t) => services.copyToClipboard(t.files.map((f) => joinPath(f.root, f.path)).join('\n')),
  },
  {
    id: 'file.rollback',
    text: () => tr('Rollback…', '回滚…'),
    icon: 'rollback',
    visible: (t) => !t.rev,
    enabled: (t) => hasService('rollback') && changesUnder(t).length > 0,
    run: async (t) => (await flush(t)) && services.rollback(items(t)),
  },
];

/** 恰好选中两个工作区文件时，可以互相比较。 */
export const twoFiles = (t: FileTarget | null): [FileId, FileId] | null => (t && !t.rev && !t.directory && t.files.length === 2 ? [t.files[0], t.files[1]] : null);
export const comparePair = async ([a, b]: [FileId, FileId]) => void ((await flush({ files: [a, b], directory: false })) && compareFiles(a, b));

/** 除当前分支外还有别的分支或标签可比较。 */
function otherRefs(root: string): boolean {
  const r = getRepo(root);
  return !!r && (r.remoteBranches.length > 0 || r.tags.length > 0 || r.localBranches.some((b) => b.name !== r.branch));
}

const isActive = (t: FileTarget) => {
  const cur = currentTarget();
  return !!cur && one(t) && fileKey(cur.files[0]) === fileKey(t.files[0]) && cur.rev === t.rev;
};

const execute = (c: Command, t: FileTarget) => async () => {
  try {
    await c.run(t);
  } catch (e) {
    notifyError(tr('Operation Failed', '操作失败'), e);
  }
};

/** 指定对象的菜单项。 */
export function fileCommand(id: string, t: FileTarget): MenuEntry {
  const c = COMMANDS.find((x) => x.id === id)!;
  return (c.visible?.(t) ?? true) && { text: c.text(t), icon: c.icon, shortcut: getAction(id) && shortcutText(id), checked: c.checked?.(t) || undefined, disabled: !c.enabled(t), run: execute(c, t) };
}

export const gitSubmenu = (t: FileTarget): MenuEntry => ({
  text: 'Git',
  submenu: () => [
    ...['file.commit', 'file.add', 'file.ignore'].map((id) => fileCommand(id, t)),
    '-',
    ...['file.annotate', 'file.showDiff', 'file.compareWithRevision', 'file.compareWithBranch', 'file.showHistory', 'file.showHistoryForSelection'].map((id) => fileCommand(id, t)),
    '-',
    fileCommand('file.rollback', t),
    '-',
    one(t) && openFileOnHosting(t.files[0], { rev: t.rev, path: t.rev ? undefined : headPath(t.files[0]), lines: t.rev || vcsState(t.files[0]) === 'clean' ? t.lines : undefined, disabled: !versioned(t) }),
  ],
});

/** 同一批命令登记为动作，作用于 currentTarget()。 */
export function registerFileActions() {
  const withTarget = <T>(fn: (t: FileTarget) => T, none: T) => () => {
    const t = useProject.getState().repos.length ? currentTarget() : null;
    return t ? fn(t) : none;
  };
  const none: FileTarget = { files: [], directory: false };
  registerActions(
    ...COMMANDS.map((c): Action => ({
      id: c.id,
      icon: c.icon,
      shortcut: c.shortcut,
      text: () => c.text(currentTarget() ?? none),
      isVisible: withTarget((t) => c.visible?.(t) ?? true, true),
      isEnabled: withTarget(c.enabled, false),
      isChecked: c.checked && withTarget(c.checked, false),
      run: withTarget((t) => execute(c, t)(), Promise.resolve()),
    })),
    {
      id: 'file.save',
      text: () => tr('Save', '保存'),
      icon: 'save',
      shortcut: { mac: 'Mod+S', win: 'Ctrl+S' },
      context: 'fileEditor',
      inTextFields: true,
      isEnabled: withTarget((t) => !t.rev, false),
      run: withTarget(async (t) => void (await openDocument(t.files[0]).save(true)), Promise.resolve()),
    },
    {
      id: 'file.moveLines',
      text: () => tr('Move Lines to Another Changelist…', '将行移到其他变更列表…'),
      shortcut: { mac: 'Mod+Shift+M', win: 'Alt+Shift+M' },
      context: 'fileEditor',
      inTextFields: true,
      isEnabled: () => hasService('chooseChangelist') && !!activeOpenFile()?.moveLines?.(),
      run: () => activeOpenFile()?.moveLines?.()?.(),
    },
    {
      id: 'file.showDiffShortcut',
      text: () => tr('Show Diff', '显示差异'),
      icon: 'diff',
      shortcut: { mac: 'Mod+D', win: 'Ctrl+D' },
      context: 'fileEditor',
      hidden: true,
      inTextFields: true,
      isEnabled: () => !!getAction('file.showDiff')?.isEnabled?.(),
      run: () => getAction('file.showDiff')?.run(),
    },
    {
      id: 'files.compareFiles',
      text: () => tr('Compare Files', '比较文件'),
      icon: 'diff',
      shortcut: { mac: 'Mod+D', win: 'Ctrl+D' },
      context: 'filesTree',
      isEnabled: () => !!twoFiles(currentTarget()) || !!getAction('file.showDiff')?.isEnabled?.(),
      run: () => {
        const pair = twoFiles(currentTarget());
        return pair ? comparePair(pair) : getAction('file.showDiff')?.run();
      },
    },
  );
}

