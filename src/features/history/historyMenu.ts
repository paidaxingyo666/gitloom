/** 文件历史表的动作：右键菜单、工具栏与快捷键共用。 */
import { shortcutText } from '@/actions/registry';
import type { FileId, FileRevision } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { DiffFile } from '@/services';
import { notifyError } from '@/state/notifications';
import type { MenuEntry } from '@/ui';
import { getRevision } from './getRevision';
import { fileName, shortHash } from './format';
import { openCommitOnHosting } from './hosting';
import { againstLocal, betweenRevisions, requestOf, revisionChange } from './requests';

/** 选中的修订按新到旧排列。 */
export function selectionDiff(sel: readonly FileRevision[]): DiffFile | null {
  if (!sel.length) return null;
  return sel.length === 1 ? revisionChange(sel[0]) : betweenRevisions(sel[sel.length - 1], sel[0]);
}

export function showDiff(sel: readonly FileRevision[], fresh = false) {
  const f = selectionDiff(sel);
  if (!f) return;
  const title = sel.length === 1 ? `${fileName(f.path)} (${shortHash(sel[0].hash)})` : `${fileName(f.path)} (${shortHash(sel[sel.length - 1].hash)}..${shortHash(sel[0].hash)})`;
  // 普通 Show Diff 复用同一个标签；“在新标签打开” 每次一个。
  services.openDiff(requestOf([f], 0, { title, ...(fresh ? null : { key: `file-history-diff:${f.root}:${f.path}` }) }));
}

/** 提交中的全部文件，定位到本文件。 */
export const showAllAffected = (r: FileRevision) => services.showCommitDiff(r.root, r.hash, r.path);

export const showFileAt = (r: FileRevision) => services.openFile({ ref: { kind: 'revision', root: r.root, rev: r.hash, path: r.path } });

export const compareWithLocal = (file: FileId, r: FileRevision) => services.openDiff(requestOf([againstLocal(file, r.hash, r.path, shortHash(r.hash), r.status === 'deleted')]));

function createPatch(sel: readonly FileRevision[]) {
  const [last] = sel;
  const first = sel[sel.length - 1];
  const paths = [...new Set(sel.flatMap((r) => [r.path, r.previousPath ?? r.path]))];
  const name = `${fileName(last.path)}.patch`;
  return sel.length === 1
    ? services.createPatch({ kind: 'commitFiles', root: last.root, hash: last.hash, parent: last.parents[0] ?? null, paths }, name)
    : services.createPatch({ kind: 'range', root: last.root, from: first.hash, to: last.hash, paths }, name);
}

/** file 为历史所属的当前文件；sel 按新到旧。reload 在工作区内容变化后调用。 */
export function historyMenu(file: FileId, sel: readonly FileRevision[]): MenuEntry[] {
  const one = sel.length === 1 ? sel[0] : null;
  const alive = !!one && one.status !== 'deleted';
  const commits = sel.map((r) => ({ root: r.root, hash: r.hash }));
  const run = (fn: () => unknown) => async () => {
    try {
      await fn();
    } catch (e) {
      notifyError(tr('Operation Failed', '操作失败'), e);
    }
  };
  const linear = !!one && one.parents.length < 2;
  return [
    { text: tr('Copy Revision Number', '复制修订号'), icon: 'copy', disabled: !sel.length, run: run(() => services.copyToClipboard(sel.map((r) => r.hash).join(' '))) },
    { text: tr('Create Patch…', '创建补丁…'), icon: 'patch', disabled: !sel.length || !hasService('createPatch'), run: run(() => createPatch(sel)) },
    '-',
    { text: tr('Get', '获取'), icon: 'down', disabled: !one, tooltip: tr('Replace the local file with this version', '用此版本替换本地文件'), run: run(() => getRevision(file, one!.hash, one!.path)) },
    { text: tr('Show File at Revision', '显示修订处的文件'), disabled: !alive, run: run(() => showFileAt(one!)) },
    { text: tr('Compare with Local', '与本地比较'), disabled: !one, run: run(() => compareWithLocal(file, one!)) },
    { text: tr('Show Diff', '显示差异'), icon: 'diff', shortcut: shortcutText('history.showDiff'), disabled: !sel.length, run: run(() => showDiff(sel)) },
    { text: tr('Show Diff in a New Tab', '在新标签中显示差异'), icon: 'openNewTab', disabled: !sel.length, run: run(() => showDiff(sel, true)) },
    { text: tr('Show All Affected Files', '显示所有受影响的文件'), icon: 'listChanges', shortcut: shortcutText('history.showAffected'), disabled: !one || !hasService('showCommitDiff'), run: run(() => showAllAffected(one!)) },
    { text: tr('Annotate', '注解'), icon: 'annotate', disabled: !alive, run: run(() => services.annotate({ root: one!.root, path: one!.path }, one!.hash)) },
    { text: tr('Show in Git Log', '在 Git 日志中显示'), icon: 'branch', disabled: !one || !hasService('showInLog'), run: run(() => services.showInLog(one!.root, one!.hash)) },
    '-',
    { text: sel.length > 1 ? tr('Revert Commits', '还原提交') : tr('Revert Commit', '还原提交'), icon: 'revertChange', disabled: !sel.length || !hasService('revertCommits'), run: run(() => services.revertCommits(commits)) },
    {
      text: tr('Revert Selected Changes', '还原所选更改'), disabled: !linear || !hasService('commitChangesAction'),
      run: run(() => services.commitChangesAction('revert', one!.root, one!.hash, [revisionFile(one!)], one!.parents[0])),
    },
    { text: tr('Fixup…', '修正提交（Fixup）…'), disabled: !linear || !hasService('fixup'), run: run(() => services.fixup(one!)) },
    { text: tr('Squash Into…', '压缩到…'), disabled: !linear || !hasService('squashInto'), run: run(() => services.squashInto(one!)) },
    '-',
    { text: tr('New Tag…', '新建标签…'), icon: 'tag', disabled: !one || !hasService('newTagDialog'), run: run(() => services.newTagDialog(one!.root, one!.hash)) },
    '-',
    openCommitOnHosting(file.root, one?.hash),
  ];
}

const revisionFile = (r: FileRevision) => {
  const { path, oldPath, status } = revisionChange(r);
  return { path, oldPath, status };
};

