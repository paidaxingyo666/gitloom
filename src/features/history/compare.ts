/** 与某个修订、分支或标签比较。 */
import { rpc } from '@/api/client';
import type { FileId, FileRevision } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { openGitTab } from '@/state/layout';
import { messageBox, choose } from '@/ui';
import type { ListItem } from '@/ui';
import { getRepo } from '@/state/project';
import { notifyError } from '@/state/notifications';
import { runTask } from '@/state/tasks';
import { authorText, commitDateText } from '@/features/log/CommitCells';
import { branchRev } from '@/features/branches/refs';
import { CompareTab } from './CompareTab';
import { fileName, shortHash } from './format';
import { againstLocal, requestOf } from './requests';
import { headPath, loadRevisions } from './revisions';
import { currentTarget, useTreeTarget } from './target';
import { fileKey } from '@/state/changes';

/** 服务签名里没有目录标记，从文件树的选择推断，再退回到查询 HEAD。 */
async function isDirectory(f: FileId): Promise<boolean> {
  if (!f.path || f.path.endsWith('/')) return true;
  const known = useTreeTarget.getState().target?.files.find((x) => fileKey(x) === fileKey(f));
  if (known?.isDirectory !== undefined) return known.isDirectory;
  const parent = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
  const list = await rpc('history.tree', { root: f.root, rev: 'HEAD', path: parent }).catch(() => []);
  return list.some((e) => e.path === f.path && e.kind === 'directory');
}

const caretLine = (f: FileId) => {
  const t = currentTarget();
  return t && fileKey(t.files[0]) === fileKey(f) ? t.lines?.[0] : undefined;
};

export function openDirectoryCompare(f: FileId, rev: string, title: string) {
  const name = f.path ? fileName(f.path) : (getRepo(f.root)?.name ?? '');
  openGitTab({ id: `compare:${fileKey(f)}:${rev}`, title: tr(`${name}: ${title} vs Local`, `${name}：${title} 与本地`), component: CompareTab, props: { file: f, rev, title }, closable: true });
}

export async function compareWithRevision(file: FileId): Promise<void> {
  const title = tr('Compare with Revision', '与修订比较');
  try {
    if (await isDirectory(file)) return await compareDirectoryWithRevision(file);
    const line = caretLine(file);
    const picked = await choose<FileRevision>({
      title: tr(`Select Revision of ${fileName(file.path)}`, `选择 ${fileName(file.path)} 的修订`),
      searchField: true,
      minWidth: 620,
      emptyText: tr('No revisions found', '没有找到修订'),
      items: async () =>
        (await runTask(tr('Loading file history', '正在加载文件历史'), (taskId) => loadRevisions({ root: file.root, path: headPath(file) }, taskId))).map(revisionItem),
    });
    if (picked) services.openDiff(requestOf([againstLocal(file, picked.hash, picked.path, shortHash(picked.hash), picked.status === 'deleted')], 0, { line }));
  } catch (e) {
    notifyError(title, e);
  }
}

const revisionItem = (r: FileRevision): ListItem<FileRevision> => ({
  value: r,
  text: r.subject,
  secondary: authorText(r),
  trailing: `${shortHash(r.hash)}  ${commitDateText(r)}`,
  searchText: `${r.hash} ${r.author.name}`,
});

async function compareDirectoryWithRevision(file: FileId) {
  const picked = await choose<FileRevision>({
    title: tr('Select Revision', '选择修订'),
    searchField: true,
    minWidth: 620,
    emptyText: tr('No revisions found', '没有找到修订'),
    items: async () => {
      const r = await runTask(tr('Loading file history', '正在加载文件历史'), (taskId) => rpc('history.open', { ...file, isDirectory: true, taskId }));
      void rpc('history.close', { historyId: r.historyId }).catch(() => {});
      return r.revisions.map(revisionItem);
    },
  });
  if (picked) openDirectoryCompare(file, picked.hash, shortHash(picked.hash));
}

interface Ref {
  rev: string;
  name: string;
  tag: boolean;
}

export async function compareWithBranch(file: FileId): Promise<void> {
  const repo = getRepo(file.root);
  if (!repo) return;
  const line = caretLine(file);
  const group = (list: readonly { name: string }[], title: string, icon: string, tag = false): ListItem<Ref>[] =>
    list.map((b, i) => ({ value: { rev: tag ? `refs/tags/${b.name}` : branchRev(repo, b.name), name: b.name, tag }, text: b.name, icon, separatorAbove: i === 0 ? title : undefined }));
  const picked = await choose<Ref>({
    title: tr('Compare with Branch or Tag', '与分支或标签比较'),
    searchField: true,
    searchPlaceholder: tr('Search for branches and tags', '搜索分支和标签'),
    emptyText: tr('Branch or tag not found', '没有找到分支或标签'),
    minWidth: 360,
    items: [
      ...group(repo.localBranches.filter((b) => b.name !== repo.branch), tr('Local', '本地'), 'branch'),
      ...group(repo.remoteBranches, tr('Remote', '远程'), 'branch'),
      ...group(repo.tags, tr('Tags', '标签'), 'tag', true),
    ],
  });
  if (!picked) return;
  try {
    const directory = await isDirectory(file);
    const path = headPath(file);
    const exists = await existsAt(file.root, picked.rev, path, directory);
    if (!exists) {
      const what = directory ? tr('Directory', '目录') : tr('File', '文件');
      await messageBox({
        title: tr('Compare with Branch or Tag', '与分支或标签比较'),
        message: picked.tag ? tr(`${what} ${path} doesn't exist in tag '${picked.name}'`, `标签 “${picked.name}” 中没有${what} ${path}`) : tr(`${what} ${path} doesn't exist in branch '${picked.name}'`, `分支 “${picked.name}” 中没有${what} ${path}`),
        type: 'info',
      });
      return;
    }
    if (directory) openDirectoryCompare(file, picked.rev, picked.name);
    else services.openDiff(requestOf([againstLocal(file, picked.rev, path, picked.name)], 0, { line }));
  } catch (e) {
    notifyError(tr('Compare with Branch or Tag', '与分支或标签比较'), e);
  }
}

async function existsAt(root: string, rev: string, path: string, directory: boolean): Promise<boolean> {
  if (!path) return true;
  if (!directory) return (await rpc('content.load', { ref: { kind: 'revision', root, rev, path } })).exists;
  return (await rpc('history.tree', { root, rev, path })).length > 0;
}
